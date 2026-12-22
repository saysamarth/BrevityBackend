const test = require('node:test');
const assert = require('node:assert/strict');
const { extractClaimReviews, normalizeVerdict } = require('../src/modules/verify/claimReview');
const fc = require('../src/modules/verify/factchecks');
const { factCheckStep, readConfig } = require('../jobs/ingest');

const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;

test('normalizeVerdict: publisher wording to four verdicts', () => {
    const cases = {
        False: 'false', Fake: 'false', 'Altered Photo/Video': 'false', 'Not True': 'false', 'AI-Generated': 'false',
        Misleading: 'misleading', 'Partly False': 'misleading', 'Half true': 'misleading', 'Missing Context': 'misleading', Satire: 'misleading',
        True: 'true', 'Mostly True': 'true', Correct: 'true',
        Unproven: 'unproven',
        'फर्जी': 'false', 'भ्रामक': 'misleading', 'गलत': 'false', 'सच': 'true',
    };
    for (const [rating, verdict] of Object.entries(cases)) assert.equal(normalizeVerdict(rating), verdict, rating);
    assert.equal(normalizeVerdict({ ratingValue: '1', bestRating: '5', worstRating: '1' }), 'false');
    assert.equal(normalizeVerdict({ ratingValue: '5', bestRating: '5', worstRating: '1' }), 'true');
    assert.equal(normalizeVerdict({ ratingValue: '3', bestRating: '5', worstRating: '1' }), 'misleading');
    assert.equal(normalizeVerdict('Explainer'), null);
    assert.equal(normalizeVerdict({}), null);
});

test('extractClaimReviews: plain, @graph and array JSON-LD blocks', () => {
    const plain = ld({ '@type': 'ClaimReview', claimReviewed: ' Rahul Gandhi blames Hindus ', reviewRating: { alternateName: 'False', ratingValue: '1' } });
    assert.deepEqual(extractClaimReviews(`<html>${plain}</html>`), [{ claim: 'Rahul Gandhi blames Hindus', rating: 'False', verdict: 'false' }]);

    const graph = ld({ '@graph': [{ '@type': 'WebPage' }, { '@type': ['ClaimReview'], claimReviewed: 'Old video shared as new', reviewRating: { alternateName: 'Misleading' } }] });
    assert.equal(extractClaimReviews(graph)[0].verdict, 'misleading');

    const arr = ld([{ '@type': 'NewsArticle' }, { '@type': 'ClaimReview', claimReviewed: 'X', reviewRating: { alternateName: 'True' } }]);
    assert.equal(extractClaimReviews(arr)[0].verdict, 'true');

    // Raw tabs inside strings (hand-written blocks) still parse.
    const messy = '<script type="application/ld+json">{"@type":"ClaimReview","claimReviewed":"A\tB","reviewRating":{"alternateName":"Fake"}}</script>';
    assert.equal(extractClaimReviews(messy)[0].claim, 'A B');
});

test('extractClaimReviews: escaped JSON inside Next.js page data', () => {
    const inner = JSON.stringify({ '@type': 'ClaimReview', claimReviewed: 'A viral video claims RBI introduced a plastic ₹10 note.', reviewRating: { alternateName: 'False' } });
    const page = `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify({ __html: inner }))}])</script>`;
    assert.deepEqual(extractClaimReviews(page), [{ claim: 'A viral video claims RBI introduced a plastic ₹10 note.', rating: 'False', verdict: 'false' }]);
});

test('extractClaimReviews: ignores pages without a usable review', () => {
    assert.deepEqual(extractClaimReviews(''), []);
    assert.deepEqual(extractClaimReviews(ld({ '@type': 'NewsArticle', headline: 'x' })), []);
    assert.deepEqual(extractClaimReviews(ld({ '@type': 'ClaimReview', claimReviewed: 'x', reviewRating: { alternateName: 'Explainer' } })), [], 'unknown verdict');
    assert.deepEqual(extractClaimReviews('<script type="application/ld+json">{broken</script>'), []);
});

test('fromLlmItem: validates the fallback answer', () => {
    assert.deepEqual(fc.fromLlmItem({ isFactCheck: false }), { status: 'skipped' });
    assert.deepEqual(fc.fromLlmItem({ isFactCheck: true, claim: ' Video shows X ', verdict: 'false' }), { status: 'ready', claim: 'Video shows X', verdict: 'false', method: 'llm' });
    assert.equal(fc.fromLlmItem({ isFactCheck: true, claim: 'x', verdict: 'Fake' }).verdict, 'false', 'free text normalised');
    assert.equal(fc.fromLlmItem({ isFactCheck: true, claim: '', verdict: 'false' }), null);
    assert.equal(fc.fromLlmItem({ isFactCheck: true, claim: 'x', verdict: 'whatever' }), null);
    assert.equal(fc.fromLlmItem(undefined), null);
});

test('config: shipped config/factcheckers.json is valid', () => {
    const configs = fc.loadFactcheckerConfigs();
    assert.ok(configs.length >= 8);
    assert.ok(configs.some((c) => c.lang === 'hi') && configs.some((c) => c.lang === 'en'));
});

/** Minimal in-memory stand-in for the FactCheck model. */
function fakeModel(initial = []) {
    const docs = initial.map((d, i) => ({ _id: `id${i}`, ...d }));
    const match = (d, f) => Object.entries(f).every(([k, v]) => {
        if (v && typeof v === 'object' && '$lt' in v) return (d[k] ?? 0) < v.$lt;
        if (v && typeof v === 'object' && '$exists' in v) return (d[k] !== undefined) === v.$exists;
        return d[k] === v;
    });
    const query = (rows) => {
        const q = { sort: () => q, limit: (n) => { rows = rows.slice(0, n); return q; }, select: () => q, lean: async () => rows.map((r) => ({ ...r })) };
        return q;
    };
    return {
        docs,
        find: (f) => query(docs.filter((d) => match(d, f))),
        async bulkWrite(ops) {
            let upsertedCount = 0;
            for (const { updateOne: { filter, update, upsert } } of ops) {
                const d = docs.find((x) => match(x, filter));
                if (d) Object.assign(d, update.$set || {});
                else if (upsert) { docs.push({ _id: `id${docs.length}`, ...update.$setOnInsert }); upsertedCount++; }
            }
            return { upsertedCount };
        },
    };
}

const raw = (n, extra = {}) => ({ url: `https://fc.example/${n}`, title: `Fact check ${n}`, description: 'd', sourceId: 'boom-en', sourceName: 'BOOM', lang: 'en', ...extra });

test('storeFactChecks: idempotent upsert by URL', async () => {
    const FactCheck = fakeModel();
    const now = new Date('2026-12-22T00:00:00Z');
    assert.deepEqual(await fc.storeFactChecks([raw(1), raw(1), raw(2), { title: 'no url' }], { FactCheck, now }), { unique: 2, inserted: 2 });
    assert.deepEqual(await fc.storeFactChecks([raw(1)], { FactCheck, now }), { unique: 1, inserted: 0 });
    assert.equal(FactCheck.docs[0].status, 'pending');
    assert.equal(FactCheck.docs[0].expiresAt.toISOString(), '2027-06-20T00:00:00.000Z');
});

test('resolvePending: ClaimReview first, LLM for the rest, retry then give up', async () => {
    const FactCheck = fakeModel([
        { ...raw(1), status: 'pending', attempts: 0 },
        { ...raw(2), status: 'pending', attempts: 0 },
        { ...raw(3), status: 'pending', attempts: 0 },
        { ...raw(4), status: 'pending', attempts: 2 },
    ]);
    const pages = {
        'https://fc.example/1': ld({ '@type': 'ClaimReview', claimReviewed: 'Claim one', reviewRating: { alternateName: 'False' } }),
    };
    const fetchPage = async (url) => {
        if (url.endsWith('/4')) throw Object.assign(new Error('nope'), { code: 'ECONNRESET' });
        return pages[url] || '<html></html>';
    };
    const llm = {
        async generate({ prompt }) {
            const n = prompt.split('\n').length;
            assert.equal(n, 3, 'only pages without markup go to the LLM');
            return { json: { items: [{ i: 0, isFactCheck: true, claim: 'Claim two', verdict: 'misleading' }, { i: 1, isFactCheck: false }] } };
        },
    };
    const s = await fc.resolvePending({ FactCheck, llmAllowance: 1, llm, fetchPage });
    assert.equal(s.claimReview, 1);
    assert.equal(s.llm, 1);
    assert.equal(s.skipped, 1);
    const [d1, d2, d3, d4] = FactCheck.docs;
    assert.deepEqual([d1.status, d1.claim, d1.verdict, d1.method], ['ready', 'Claim one', 'false', 'claimreview']);
    assert.deepEqual([d2.status, d2.verdict, d2.method], ['ready', 'misleading', 'llm']);
    assert.equal(d3.status, 'skipped');
    assert.deepEqual([d4.status, d4.attempts], ['failed', 3], 'unresolved on its last attempt');
});

test('resolvePending: no LLM budget leaves items pending for the next run', async () => {
    const FactCheck = fakeModel([{ ...raw(1), status: 'pending', attempts: 0 }]);
    const llm = { generate: async () => assert.fail('no LLM call without budget') };
    const s = await fc.resolvePending({ FactCheck, llmAllowance: 0, llm, fetchPage: async () => '' });
    assert.equal(s.llmCalls, 0);
    assert.deepEqual([FactCheck.docs[0].status, FactCheck.docs[0].attempts], ['pending', 1]);
});

test('factCheckStep: stores, resolves, embeds and counts quota', async (t) => {
    const FactCheck = require('../src/modules/verify/factcheck.model');
    const fake = fakeModel();
    t.mock.method(FactCheck, 'find', fake.find);
    t.mock.method(FactCheck, 'bulkWrite', fake.bulkWrite);
    const counts = {};
    const usage = { getUsage: async () => 0, addUsage: async (name, n) => { counts[name] = (counts[name] || 0) + n; } };
    const embedMod = require('../src/modules/ingest/embedder');
    t.mock.method(embedMod, 'embedItems', async (items) => ({ vectors: items.map(() => [1, 0]), errors: [] }));

    const cfg = { ...readConfig({}), factcheckLlmDailyBudget: 0 };
    const pages = { 'https://fc.example/1': ld({ '@type': 'ClaimReview', claimReviewed: 'C', reviewRating: { alternateName: 'False' } }) };
    t.mock.method(require('axios'), 'get', async (url) => ({ data: pages[url] || '' }));
    const s = await factCheckStep({ cfg, now: new Date(), items: [raw(1), raw(2)], usage });
    assert.equal(s.inserted, 2);
    assert.equal(s.claimReview, 1);
    assert.equal(s.embedded, 1);
    assert.equal(counts.embed, 1);
    assert.equal(counts['factcheck-llm'] || 0, 0);
});

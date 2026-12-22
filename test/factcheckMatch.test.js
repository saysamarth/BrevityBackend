const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../src/modules/verify/factcheckMatch');
const { createGoogleFactCheck } = require('../src/providers/factcheck/google');
const { factMatchStep, readConfig } = require('../jobs/ingest');

const chain = (rows) => {
    const q = { sort: () => q, limit: (n) => { rows = rows.slice(0, n); return q; }, select: () => q, lean: async () => rows };
    return q;
};
const idIn = (f, id) => !f?._id?.$in || f._id.$in.map(String).includes(String(id));

/** Fakes for Story / Article / FactCheck holding plain arrays. */
function world({ stories = [], articles = [], factChecks = [] } = {}) {
    const storyWrites = [];
    const fcUpdates = [];
    return {
        storyWrites,
        fcUpdates,
        Story: {
            find: (f) => chain(f?.lastSeen ? stories.filter((s) => !s.factMatch) : stories.filter((s) => idIn(f, s._id))),
            bulkWrite: async (ops) => { storyWrites.push(...ops); },
        },
        Article: { find: (f) => chain(articles.filter((a) => idIn(f, a._id))) },
        FactCheck: {
            find: (f) => chain(f?.status ? factChecks.filter((x) => x.embeddedAt && !x.matchedAt) : factChecks.filter((x) => idIn(f, x._id) && (!f?.url || f.url.$in.includes(x.url)))),
            updateMany: async (f, u) => { fcUpdates.push({ ids: f._id.$in.map(String), set: u.$set }); },
            bulkWrite: async (ops) => {
                for (const { updateOne: { update } } of ops) factChecks.push({ _id: `api${factChecks.length}`, ...update.$setOnInsert });
            },
        },
    };
}

const fcDoc = (id, extra = {}) => ({ _id: id, url: `https://fc/${id}`, publisher: 'BOOM', verdict: 'false', rating: 'False', claim: `claim ${id}`, title: `FC ${id}`, embedding: [1, 0], embeddedAt: new Date(), ...extra });

test('buildPrompt: story, its claims and the fact-check with verdict and headline', () => {
    const p = m.buildPrompt([{
        story: { title: 'RBI plastic notes', claimCheck: { claims: [{ text: 'RBI introduced plastic notes' }] } },
        lead: { description: 'Viral report' },
        factCheck: { publisher: 'Newschecker', verdict: 'false', title: 'No plastic notes', claim: 'RBI introduced plastic ₹10 note' },
    }]);
    assert.match(p, /Pair 0:\n {2}Story: RBI plastic notes — Viral report\n {2}Story claims: RBI introduced plastic notes\n {2}Fact-check by Newschecker \(verdict: false\): headline "No plastic notes"; claim checked: "RBI introduced plastic ₹10 note"/);
});

test('confirmPairs: valid relations only, stops on rate limit', async () => {
    const pairs = Array.from({ length: 10 }, (_, i) => ({ story: { title: `s${i}` }, factCheck: fcDoc(`f${i}`) }));
    let calls = 0;
    const llm = {
        async generate() {
            calls++;
            if (calls === 2) throw Object.assign(new Error('quota'), { code: 'rate_limited' });
            return { json: { pairs: [{ i: 0, relation: 'same' }, { i: 1, relation: 'maybe' }, { i: 9, relation: 'same' }, { i: 2, relation: 'debunks' }] } };
        },
    };
    const r = await m.confirmPairs(pairs, { llm, batchSize: 8 });
    assert.deepEqual(r.relations, ['same', null, 'debunks', null, null, null, null, null, null, null]);
    assert.equal(r.calls, 2);
});

test('matchFactChecks: both search directions, threshold, confirmation, bookkeeping', async () => {
    const w = world({
        stories: [
            { _id: 's1', title: 'Story 1', leadArticleId: 'a1', claimCheck: { stakes: 'normal', claims: [] } },
            { _id: 's2', title: 'Story 2', leadArticleId: 'a2' },
            { _id: 's3', title: 'Story 3', leadArticleId: 'a3', factChecks: [{ factCheckId: 'f9', relation: 'related' }] },
        ],
        articles: [{ _id: 'a1', embedding: [1] }, { _id: 'a2', embedding: [1] }, { _id: 'a3', embedding: [1] }],
        factChecks: [fcDoc('f1'), fcDoc('f2', { verdict: 'misleading' }), fcDoc('f9', { matchedAt: new Date() }), fcDoc('fNew')],
    });
    const factCheckSearch = async () => [{ factCheckId: 'f1', cos: 0.9 }, { factCheckId: 'f2', cos: 0.79 }];
    const articleSearch = async () => [{ storyId: 's2', cos: 0.85 }, { storyId: null, cos: 0.99 }, { storyId: 's3', cos: 0.6 }];
    const prompts = [];
    const llm = {
        async generate({ prompt }) {
            prompts.push(prompt);
            const n = (prompt.match(/^Pair \d+:/gm) || []).length;
            return { json: { pairs: Array.from({ length: n }, (_, i) => ({ i, relation: i === 0 ? 'same' : 'related' })) } };
        },
    };
    const now = new Date('2026-12-22T12:00:00Z');
    const s = await m.matchFactChecks({ ...w, now, confirmAllowance: 2, llm, factCheckSearch, articleSearch, api: { enabled: false } });

    // Stories -> f1 at 0.9 (f2 at 0.79 is below the threshold); new fact-checks f1, f2, fNew -> s2 at 0.85
    // (the 0.99 hit has no story, s3's 0.6 is too low). s2-f1 found both ways counts once.
    assert.equal(s.candidates, 5);
    assert.equal(s.judged, 5);
    assert.equal(s.same, 1);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /^Pair 0:\n {2}Story: Story \d/, 'highest similarity first');
    const pushes = w.storyWrites.filter((o) => o.updateOne.update.$push);
    const entries = pushes.flatMap((o) => o.updateOne.update.$push.factChecks.$each.map((e) => `${o.updateOne.filter._id}:${e.factCheckId}`)).sort();
    assert.deepEqual(entries, ['s1:f1', 's2:f1', 's2:f2', 's2:fNew', 's3:f1']);
    const first = pushes[0].updateOne.update.$push.factChecks.$each[0];
    assert.deepEqual(Object.keys(first).sort(), ['claim', 'cos', 'factCheckId', 'judgedAt', 'publisher', 'rating', 'relation', 'url', 'verdict']);
    const marked = w.storyWrites.filter((o) => o.updateOne.update.$set).map((o) => o.updateOne.filter._id);
    assert.deepEqual(marked.sort(), ['s1', 's2', 's3']);
    assert.deepEqual(w.fcUpdates, [{ ids: ['f1', 'f2', 'fNew'], set: { matchedAt: now } }]);
});

test('matchFactChecks: no confirmation budget leaves pairs open for the next run', async () => {
    const w = world({
        stories: [{ _id: 's1', title: 'S', leadArticleId: 'a1' }, { _id: 's2', title: 'quiet', leadArticleId: 'a2' }],
        articles: [{ _id: 'a1', embedding: [1] }, { _id: 'a2', embedding: [1] }],
        factChecks: [fcDoc('f1', { matchedAt: new Date() })],
    });
    let n = 0;
    const search = async () => (n++ === 0 ? [{ factCheckId: 'f1', cos: 0.95 }] : []);
    const llm = { generate: async () => assert.fail('no budget, no call') };
    const s = await m.matchFactChecks({ ...w, confirmAllowance: 0, llm, factCheckSearch: search, articleSearch: async () => [], api: { enabled: false } });
    assert.equal(s.candidates, 1);
    assert.equal(s.open, 1);
    const marked = w.storyWrites.map((o) => o.updateOne.filter._id);
    assert.deepEqual(marked, ['s2'], 's1 has an open pair: searched again next run');
});

test('matchFactChecks: a missing index is reported, not thrown', async () => {
    const w = world({ stories: [{ _id: 's1', leadArticleId: 'a1' }], articles: [{ _id: 'a1', embedding: [1] }], factChecks: [fcDoc('f1')] });
    const boom = async () => { throw new Error('index not found'); };
    const s = await m.matchFactChecks({ ...w, factCheckSearch: boom, articleSearch: boom, api: { enabled: false } });
    assert.equal(s.errors.length, 2);
    assert.deepEqual(w.fcUpdates, [], 'unswept fact-checks stay unmarked');
});

test('matchFactChecks: Google API results for high-stakes stories become confirmed pairs', async () => {
    const w = world({
        stories: [
            { _id: 's1', title: 'Plastic notes', leadArticleId: 'a1', claimCheck: { stakes: 'high', claims: [{ text: 'RBI introduced plastic notes' }] } },
            { _id: 's2', title: 'Cricket', leadArticleId: 'a2', claimCheck: { stakes: 'normal', claims: [{ text: 'x' }] } },
        ],
        articles: [],
    });
    const queries = [];
    const api = { enabled: true, search: async (q) => { queries.push(q); return [{ url: 'https://fc/api1', publisher: 'Factly', claim: 'RBI introduced plastic notes', rating: 'False', title: 'No' }, { url: 'https://fc/x', claim: 'y', rating: 'Explainer' }]; } };
    const llm = { generate: async () => ({ json: { pairs: [{ i: 0, relation: 'same' }] } }) };
    const s = await m.matchFactChecks({ ...w, confirmAllowance: 1, apiQueries: 5, api, llm, factCheckSearch: async () => [], articleSearch: async () => [] });
    assert.deepEqual(queries, ['RBI introduced plastic notes'], 'only high-stakes stories');
    assert.equal(s.api, 1);
    assert.equal(s.same, 1);
    const entry = w.storyWrites.find((o) => o.updateOne.update.$push).updateOne.update.$push.factChecks.$each[0];
    assert.equal(entry.publisher, 'Factly');
    assert.equal(entry.verdict, 'false');
});

test('google provider: disabled without a key; key sent as a header; results flattened', async () => {
    assert.equal(createGoogleFactCheck({}).enabled, false);
    assert.deepEqual(await createGoogleFactCheck({}).search('x'), []);
    let seen;
    const http = {
        get: async (url, opts) => {
            seen = { url, opts };
            return { data: { claims: [{ text: 'Claim', claimReview: [{ url: 'https://r', publisher: { name: 'BOOM' }, textualRating: 'False', languageCode: 'en', reviewDate: '2026-12-01T00:00:00Z', title: 'T' }, { publisher: {} }] }] } };
        },
    };
    const out = await createGoogleFactCheck({ apiKey: 'k', http }).search('plastic notes', { languageCode: 'hi' });
    assert.equal(seen.opts.headers['X-goog-api-key'], 'k');
    assert.ok(!JSON.stringify(seen.opts.params).includes('k"'), 'key not in query params');
    assert.equal(seen.opts.params.languageCode, 'hi');
    assert.deepEqual(out, [{ url: 'https://r', publisher: 'BOOM', claim: 'Claim', rating: 'False', lang: 'en', publishedAt: new Date('2026-12-01T00:00:00Z'), title: 'T' }]);
});

test('factMatchStep: budgeted confirmation, usage recorded', async () => {
    const counts = {};
    const usage = { getUsage: async () => 0, addUsage: async (n, k) => { counts[n] = k; } };
    let seen;
    const match = async (opts) => { seen = opts; return { calls: 2, judged: 3 }; };
    const cfg = { ...readConfig({}), factmatchDailyBudget: 1440, factmatchPerRunCap: 4 };
    const r = await factMatchStep({ Article: {}, cfg, now: new Date('2026-12-22T20:00:00Z'), usage, match });
    assert.equal(seen.confirmAllowance, 4);
    assert.equal(seen.minCos, 0.8);
    assert.equal(r.judged, 3);
    assert.equal(counts.factmatch, 2);
});

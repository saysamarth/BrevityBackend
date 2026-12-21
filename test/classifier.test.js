const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyItems, toClassification, buildPrompt, CATEGORIES } = require('../src/modules/ingest/classifier');
const { classifyPending } = require('../jobs/ingest');

test('toClassification: keeps valid values, drops off-list ones', () => {
    const out = toClassification({
        category: 'sports', scope: 'national', sentiment: 'positive', state: 'in-mh', city: ' Mumbai ',
        entities: [
            { name: 'Virat Kohli', type: 'person' }, { name: 'virat kohli', type: 'person' },
            { name: 'BCCI', type: 'weird' }, { name: 'x', type: 'org' },
        ],
    });
    assert.deepEqual(out, {
        category: 'sports', scope: 'national', sentiment: 'positive', state: 'IN-MH', city: 'Mumbai',
        entities: [{ name: 'Virat Kohli', type: 'person' }, { name: 'BCCI', type: 'other' }],
    });
    assert.deepEqual(toClassification({ category: 'gossip', scope: 'galactic', state: 'IN-ZZ', city: 'null' }), {});
    assert.deepEqual(toClassification(null), {});
    // National story placed in New Delhi only because Parliament sits there
    assert.deepEqual(toClassification({ scope: 'national', city: 'New Delhi' }), { scope: 'national' });
    assert.deepEqual(toClassification({ state: 'IN-DL', city: 'New Delhi' }), { state: 'IN-DL', city: 'New Delhi' });
});

test('toClassification: at most 6 entities', () => {
    const entities = Array.from({ length: 9 }, (_, i) => ({ name: `Entity ${i}`, type: 'org' }));
    assert.equal(toClassification({ entities }).entities.length, 6);
});

test('buildPrompt: numbered lines with language and source, description trimmed', () => {
    const p = buildPrompt([
        { title: 'A', description: 'A', lang: 'en', sourceName: 'X' },
        { title: 'ख', description: '<p>विवरण</p>', lang: 'hi', sourceName: 'Y' },
    ]);
    assert.match(p, /\[0\] \(en; X\) A\n/);
    assert.match(p, /\[1\] \(hi; Y\) ख — विवरण/);
    assert.ok(CATEGORIES.every((c) => p.includes(c)));
});

function fakeLLM(handler) {
    const calls = [];
    return { calls, async generate(req) { calls.push(req); return handler(req, calls.length); } };
}

test('classifyItems: batches, maps by index, skipped items become {}', async () => {
    const docs = Array.from({ length: 5 }, (_, i) => ({ title: `t${i}` }));
    const llm = fakeLLM((req) => {
        const n = (req.prompt.match(/^\[\d+\]/gm) || []).length;
        // Answer every item except index 1 of each batch.
        return { json: { items: Array.from({ length: n }, (_, i) => ({ i, category: 'world', scope: 'international', sentiment: 'neutral', entities: [] })).filter((x) => x.i !== 1) } };
    });
    const res = await classifyItems(docs, { llm, batchSize: 3, model: 'lite' });
    assert.equal(llm.calls.length, 2);
    assert.equal(llm.calls[0].model, 'lite');
    assert.ok(llm.calls[0].schema);
    assert.equal(res.results[0].category, 'world');
    assert.deepEqual(res.results[1], {});
    assert.deepEqual(res.results[4], {});
    assert.equal(res.calls, 2);
});

test('classifyItems: retries retryable errors, gives up on others, respects maxCalls', async () => {
    const waits = [];
    const flaky = fakeLLM((req, n) => {
        if (n === 1) throw Object.assign(new Error('busy'), { code: 'unavailable' });
        return { json: { items: [{ i: 0, category: 'other', scope: 'national', sentiment: 'neutral', entities: [] }] } };
    });
    const ok = await classifyItems([{ title: 'a' }], { llm: flaky, wait: async (ms) => waits.push(ms) });
    assert.equal(ok.results[0].category, 'other');
    assert.equal(ok.calls, 2);
    assert.equal(waits.length, 1);

    const bad = fakeLLM(() => { throw Object.assign(new Error('nope'), { code: 'bad_request' }); });
    const res = await classifyItems([{ title: 'a' }, { title: 'b' }], { llm: bad, batchSize: 1, wait: async () => {} });
    assert.deepEqual(res.results, [null, null]);
    assert.equal(res.errors.length, 2);

    const capped = fakeLLM(() => ({ json: { items: [] } }));
    const r2 = await classifyItems([{ title: 'a' }, { title: 'b' }, { title: 'c' }], { llm: capped, batchSize: 1, maxCalls: 2, wait: async () => {} });
    assert.equal(capped.calls.length, 2);
    assert.equal(r2.results[2], null, 'not sent → not marked');
});

test('classifyPending: fetches allowance*batch docs, writes classifiedAt, records calls', async () => {
    const docs = [{ _id: 1, title: 'a' }, { _id: 2, title: 'b' }];
    let limit;
    let ops;
    const Article = {
        countDocuments: async () => 2,
        find() {
            const q = { sort: () => q, limit: (n) => { limit = n; return q; }, select: () => q, lean: async () => docs };
            return q;
        },
        bulkWrite: async (o) => { ops = o; },
    };
    const now = new Date('2026-12-21T20:00:00Z');
    const added = [];
    const cfg = { classifyDailyBudget: 300, classifyPerRunCap: 4, classifyBatchSize: 25, classifyRpm: 10, classifyMaxAgeHours: 48, intervalMin: 30, classifyModel: 'lite' };
    const res = await classifyPending({
        Article, cfg, now,
        usage: { getUsage: async () => 0, addUsage: async (name, n) => added.push([name, n]) },
        classify: async (d, opts) => {
            assert.equal(opts.maxCalls, 4);
            return { results: [{ category: 'sports' }, null], calls: 1, errors: [] };
        },
    });
    assert.equal(limit, 100);
    assert.equal(ops.length, 1, 'failed item stays pending');
    assert.deepEqual(ops[0].updateOne.update.$set, { category: 'sports', classifiedAt: now });
    assert.deepEqual(added, [['classify', 1]]);
    assert.equal(res.classified, 1);
});

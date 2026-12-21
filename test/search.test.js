const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeResults, relevantVectorHits, normalizeQuery, keywordRegexes, queryVector } = require('../src/modules/search/search.service');
const { parseSearchQuery } = require('../src/modules/search/search.controller');

const NOW = new Date('2026-12-22T12:00:00Z');

test('normalizeQuery: case, punctuation, spaces, length', () => {
    assert.equal(normalizeQuery('  "RBI"  Rate-cut?! '), 'rbi rate-cut');
    assert.equal(normalizeQuery('दिल्ली   बस'), 'दिल्ली बस');
    assert.equal(normalizeQuery('x'.repeat(300)).length, 200);
});

test('keywordRegexes: drops stopwords, escapes regex characters, max 6', () => {
    assert.deepEqual(keywordRegexes('rules for the foreigners').map((r) => r.source), ['rules', 'foreigners']);
    assert.ok(keywordRegexes('c++ (beta)')[0].test('C++ launch'));
    assert.equal(keywordRegexes('a1 b2 c3 d4 e5 f6 g7 h8').length, 6);
    assert.deepEqual(keywordRegexes('की और'), []);
});

test('relevantVectorHits: floor, relative window, flat-noise rejection', () => {
    const hits = (cosines) => cosines.map((cos, i) => ({ _id: i, cos }));
    // Nonsense query: flat list topping out at 0.608 → nothing
    assert.equal(relevantVectorHits(hits([0.608, 0.599, 0.595, 0.593, 0.592, 0.59, 0.589, 0.589, 0.589, 0.588])).length, 0);
    // Real query: keep the top cluster only
    assert.deepEqual(relevantVectorHits(hits([0.72, 0.717, 0.692, 0.635, 0.62])).map((h) => h._id), [0, 1, 2]);
    // Weak but peaked: floor 0.6 applies
    assert.deepEqual(relevantVectorHits(hits([0.632, 0.631, 0.598])).map((h) => h._id), [0, 1]);
    assert.deepEqual(relevantVectorHits([]), []);
});

test('mergeResults: keyword boost, keyword-only hits, recency nudge', () => {
    const fresh = NOW.toISOString();
    const old = new Date(NOW.getTime() - 10 * 864e5).toISOString();
    const out = mergeResults(
        [{ _id: 'a', cos: 0.70, publishedAt: old }, { _id: 'b', cos: 0.68, publishedAt: old }],
        [{ _id: 'b', publishedAt: old }, { _id: 'k', publishedAt: fresh }],
        { now: NOW },
    );
    assert.deepEqual(out.map((r) => r._id), ['b', 'k', 'a']);
    assert.ok(Math.abs(out[0].score - 0.8) < 1e-9);
});

test('parseSearchQuery: validation and defaults', () => {
    assert.deepEqual(parseSearchQuery({ q: ' isro ' }), { q: 'isro', langs: [], page: 1, pageSize: 20, days: 30 });
    assert.deepEqual(parseSearchQuery({ q: 'isro', lang: 'en,HI', page: '2', pageSize: '99', days: '90' }).langs, ['en', 'hi']);
    assert.throws(() => parseSearchQuery({ q: 'a' }), { status: 400 });
    assert.throws(() => parseSearchQuery({}), { status: 400 });
    assert.throws(() => parseSearchQuery({ q: 'ok', lang: 'english' }), { status: 400 });
});

function fakeCache(initial = {}) {
    const store = { ...initial };
    return {
        store,
        findById: (id) => ({ lean: async () => store[id] || null }),
        updateOne: async (q, u) => { store[q._id] = { ...(store[q._id] || {}), ...(u.$set || {}) }; },
    };
}

test('queryVector: cache hit, embed within budget (normalised), budget spent, LLM error', async () => {
    const usageLog = [];
    const usage = (used) => ({ getUsage: async () => used, addUsage: async (n, k) => usageLog.push([n, k]) });
    const llm = { embeddingModel: 'm', embed: async () => [[3, 4]] };

    const hit = await queryVector('isro', { cache: fakeCache({ isro: { embedding: [1, 0] } }), usage: usage(0), dailyBudget: 5, llm });
    assert.deepEqual(hit, { vector: [1, 0], source: 'cache' });

    const cache = fakeCache();
    const fresh = await queryVector('isro', { cache, usage: usage(0), dailyBudget: 5, llm, now: NOW });
    assert.deepEqual(fresh, { vector: [0.6, 0.8], source: 'embed' });
    assert.deepEqual(cache.store.isro.embedding, [0.6, 0.8]);
    assert.deepEqual(usageLog, [['embed_query', 1]]);

    assert.deepEqual(await queryVector('x', { cache: fakeCache(), usage: usage(5), dailyBudget: 5, llm }), { vector: null, source: 'budget' });
    const broken = { embed: async () => { throw new Error('429'); } };
    assert.deepEqual(await queryVector('x', { cache: fakeCache(), usage: usage(0), dailyBudget: 5, llm: broken }), { vector: null, source: 'error' });
});

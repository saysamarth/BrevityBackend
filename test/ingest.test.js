const test = require('node:test');
const assert = require('node:assert/strict');
const { quotaClock, runAllowance } = require('../src/modules/ingest/quota');
const { embedPending, readConfig } = require('../jobs/ingest');
const Article = require('../src/modules/news/article.model');

test('quotaClock: days roll over at midnight Pacific, not UTC', () => {
    // 07:59 UTC on Dec 21 = 23:59 PST on Dec 20
    assert.deepEqual(quotaClock(new Date('2026-12-21T07:59:00Z')), { day: '2026-12-20', minuteOfDay: 1439 });
    assert.deepEqual(quotaClock(new Date('2026-12-21T08:00:00Z')), { day: '2026-12-21', minuteOfDay: 0 });
    // PDT in summer: midnight = 07:00 UTC
    assert.deepEqual(quotaClock(new Date('2026-07-01T07:00:00Z')), { day: '2026-07-01', minuteOfDay: 0 });
});

test('runAllowance: token bucket spreads the daily budget across the day', () => {
    const base = { dailyBudget: 720, intervalMin: 30 };
    // First run of the day may spend one interval's share: 720 * 30/1440 = 15
    assert.equal(runAllowance({ ...base, used: 0, minuteOfDay: 0 }), 15);
    // A late first run catches up on unused budget
    assert.equal(runAllowance({ ...base, used: 0, minuteOfDay: 720 }), 375);
    assert.equal(runAllowance({ ...base, used: 0, minuteOfDay: 720, perRunCap: 200 }), 200);
    // Already ahead of schedule → 0, never negative
    assert.equal(runAllowance({ ...base, used: 500, minuteOfDay: 60 }), 0);
    // Never more than the daily budget in total
    assert.equal(runAllowance({ ...base, used: 700, minuteOfDay: 1430 }), 20);
    assert.equal(runAllowance({ ...base, used: 720, minuteOfDay: 1439 }), 0);
});

test('Article.embedding defaults to undefined so $exists:false finds pending work', () => {
    const doc = new Article({ title: 't', url: 'https://u', publishedAt: new Date(), sourceName: 's' });
    assert.equal(doc.embedding, undefined);
});

test('readConfig: defaults and env overrides (empty strings fall back)', () => {
    assert.equal(readConfig({}).embedDailyBudget, 800);
    assert.equal(readConfig({ EMBED_DAILY_BUDGET: '' }).embedDailyBudget, 800);
    assert.equal(readConfig({ EMBED_DAILY_BUDGET: '300', EMBED_RPM: '50' }).embedRpm, 50);
});

function fakeArticleModel(docs) {
    const calls = { find: null, bulk: null };
    return {
        calls,
        countDocuments: async () => docs.length,
        find(filter) {
            calls.find = { filter };
            const q = {
                sort(s) { calls.find.sort = s; return q; },
                limit(n) { calls.find.limit = n; return q; },
                select() { return q; },
                lean: async () => docs.slice(0, calls.find.limit),
            };
            return q;
        },
        bulkWrite: async (ops) => { calls.bulk = ops; },
    };
}

const cfg = { embedDailyBudget: 1440, embedPerRunCap: 3, embedRpm: 90, intervalMin: 30, embedMaxAgeHours: 72 };
const NOW = new Date('2026-12-21T20:00:00Z'); // noon PST

test('embedPending: newest first, capped, writes vectors, records usage', async () => {
    const docs = [{ _id: 1, title: 'a' }, { _id: 2, title: 'b' }, { _id: 3, title: 'c' }, { _id: 4, title: 'd' }];
    const Article = fakeArticleModel(docs);
    const added = [];
    const res = await embedPending({
        Article, cfg, now: NOW,
        usage: { getUsage: async () => 10, addUsage: async (name, n) => added.push([name, n]) },
        embed: async (items) => ({ vectors: items.map((d) => (d._id === 2 ? null : [1, 0])), embedded: items.length - 1, failed: 1, errors: ['x'] }),
    });
    assert.deepEqual(Article.calls.find.sort, { publishedAt: -1, trust: -1 });
    assert.equal(Article.calls.find.limit, 3);
    assert.deepEqual(Article.calls.find.filter.embedding, { $exists: false });
    assert.deepEqual(Article.calls.bulk.map((o) => o.updateOne.filter._id), [1, 3]);
    assert.deepEqual(Article.calls.bulk[0].updateOne.update.$set.embedding, [1, 0]);
    assert.deepEqual(added, [['embed', 3]]); // attempted, incl. the failed one
    assert.equal(res.usedToday, 13);
    assert.equal(res.embedded, 2);
});

test('embedPending: no allowance → no LLM call', async () => {
    let called = false;
    const res = await embedPending({
        Article: fakeArticleModel([{ _id: 1, title: 'a' }]), cfg: { ...cfg, embedDailyBudget: 10 }, now: NOW,
        usage: { getUsage: async () => 10, addUsage: async () => {} },
        embed: async () => { called = true; },
    });
    assert.equal(called, false);
    assert.equal(res.allowance, 0);
});

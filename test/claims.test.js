const test = require('node:test');
const assert = require('node:assert/strict');
const claims = require('../src/modules/verify/claims');
const { claimsStep, readConfig } = require('../jobs/ingest');

const art = (id, extra = {}) => ({ _id: id, title: `Title ${id}`, description: `Desc ${id}`, sourceName: `Pub ${id}`, lang: 'en', trust: 0.8, publishedAt: '2026-12-21T10:00:00Z', ...extra });

test('memberHash: order-independent, changes with membership', () => {
    assert.equal(claims.memberHash(['a', 'b']), claims.memberHash(['b', 'a']));
    assert.notEqual(claims.memberHash(['a', 'b']), claims.memberHash(['a', 'b', 'c']));
});

test('pickMembers: lead first, newest per outlet, at most six', () => {
    const arts = [
        art('lead', { sourceName: 'Hindu', publishedAt: '2026-12-21T10:00:00Z' }),
        art('ht-old', { sourceName: 'HT', publishedAt: '2026-12-21T10:30:00Z' }),
        art('ht-new', { sourceName: 'HT', publishedAt: '2026-12-22T01:00:00Z' }),
        ...['A', 'B', 'C', 'D', 'E'].map((p, i) => art(p, { sourceName: p, publishedAt: `2026-12-21T1${i}:00:00Z` })),
    ];
    const picked = claims.pickMembers({ leadArticleId: 'lead' }, arts).map((a) => a._id);
    assert.equal(picked.length, 6);
    assert.equal(picked[0], 'lead');
    assert.ok(picked.includes('ht-new') && !picked.includes('ht-old'), 'newest report of each outlet first');
    assert.deepEqual(claims.pickMembers({ leadArticleId: 'missing' }, [art('x')]).map((a) => a._id), ['x']);
});

test('buildPrompt: numbered reports with outlet, language and time', () => {
    const p = claims.buildPrompt([{ members: [art('a', { title: 'Same', description: 'Same' }), art('b', { publishedAt: undefined })] }]);
    assert.match(p, /Story 0:\n {2}\[1\] \(Pub a; en; 2026-12-21 10:00 UTC\) Same\n/);
    assert.match(p, /\[2\] \(Pub b; en\) Title b — Desc b/);
});

test('toClaimCheck: keeps only valid kinds, members and claims', () => {
    const members = [art('a'), art('b'), art('c')];
    assert.equal(claims.toClaimCheck({ kind: 'rumour', stakes: 'high', claims: [] }, members), null);
    assert.equal(claims.toClaimCheck({ kind: 'report', stakes: 'max', claims: [] }, members), null);
    const r = claims.toClaimCheck({
        kind: 'report',
        stakes: 'high',
        claims: [
            { text: ' Six killed ', supports: [1, 1, 2, 9, 0, 1.5], contradicts: [2, 3], note: 'deaths: 6 vs 8' },
            { text: 'No contradiction', supports: [1], contradicts: [], note: 'ignored' },
            { text: '', supports: [1], contradicts: [] },
            { text: 'Three', supports: [], contradicts: [] },
            { text: 'Four (dropped)', supports: [], contradicts: [] },
        ],
    }, members);
    assert.deepEqual(r, {
        kind: 'report',
        stakes: 'high',
        claims: [
            { text: 'Six killed', supports: ['a', 'b'], contradicts: ['c'], note: 'deaths: 6 vs 8' },
            { text: 'No contradiction', supports: ['a'], contradicts: [] },
            { text: 'Three', supports: [], contradicts: [] },
        ],
    });
});

test('toClaimCheck: a contradiction from a much later report is an update', () => {
    const members = [
        art('early1', { publishedAt: '2026-12-21T10:30:00Z' }),
        art('early2', { publishedAt: '2026-12-21T11:00:00Z' }),
        art('late', { publishedAt: '2026-12-21T21:00:00Z' }),
        art('close', { publishedAt: '2026-12-21T11:30:00Z' }),
    ];
    const claim = (contradicts) => claims.toClaimCheck({ kind: 'report', stakes: 'high', claims: [{ text: 'Six killed', supports: [1, 2], contradicts }] }, members).claims[0];
    assert.equal(claim([3]).updated, true, '10 hours later');
    assert.equal(claim([4]).updated, undefined, '30 minutes later is a real disagreement');
    assert.equal(claim([3, 4]).updated, undefined);
    const older = claims.toClaimCheck({ kind: 'report', stakes: 'high', claims: [{ text: 'Eight killed', supports: [3], contradicts: [1] }] }, members).claims[0];
    assert.equal(older.updated, true, 'the old figure contradicting the new one is the same update');
});

test('checkClaims: batches, maps answers back, stops when rate limited', async () => {
    const work = Array.from({ length: 7 }, (_, i) => ({ members: [art(`s${i}`)] }));
    const prompts = [];
    const llm = {
        async generate({ prompt }) {
            prompts.push(prompt);
            if (prompts.length === 2) throw Object.assign(new Error('quota'), { code: 'rate_limited' });
            const n = (prompt.match(/^Story \d+:/gm) || []).length;
            return { json: { stories: Array.from({ length: n }, (_, i) => ({ i, kind: 'report', stakes: 'normal', claims: [{ text: `c${i}`, supports: [1], contradicts: [] }] })) } };
        },
    };
    const r = await claims.checkClaims(work, { llm, batchSize: 5, wait: async () => {} });
    assert.equal(r.calls, 2);
    assert.equal(r.rateLimited, true);
    assert.deepEqual(r.results.map((x) => x?.claims[0].supports[0] || null), ['s0', 's1', 's2', 's3', 's4', null, null]);
});

test('checkClaims: retries transient errors, respects maxCalls', async () => {
    let n = 0;
    const llm = { async generate() { n++; if (n === 1) throw Object.assign(new Error('503'), { code: 'unavailable' }); return { json: { stories: [{ i: 0, kind: 'opinion', stakes: 'normal', claims: [] }] } }; } };
    const r = await claims.checkClaims([{ members: [art('a')] }, { members: [art('b')] }], { llm, batchSize: 1, maxCalls: 2, wait: async () => {} });
    assert.equal(r.calls, 2);
    assert.equal(r.results[0].kind, 'opinion');
    assert.equal(r.results[1], null, 'second story waits: no calls left');
});

function fakeModels(stories, articles) {
    const writes = [];
    const q = (rows) => {
        const o = { sort: () => o, limit: (n) => { rows = rows.slice(0, n); return o; }, select: () => o, lean: async () => rows };
        return o;
    };
    return {
        writes,
        Story: { find: () => q(stories), bulkWrite: async (ops) => { writes.push(...ops); } },
        Article: { find: ({ storyId }) => q(articles.filter((a) => storyId.$in.some((id) => id === a.storyId))) },
    };
}

test('claimCheckPending: only stories whose members changed, result stored with hash', async () => {
    const stories = [
        { _id: 's1', leadArticleId: 'a1', sourceCount: 2 },
        { _id: 's2', leadArticleId: 'b1', sourceCount: 1, claimCheck: { hash: claims.memberHash(['b1']) } },
        { _id: 's3', leadArticleId: 'c1', sourceCount: 1 },
    ];
    const articles = [art('a1', { storyId: 's1' }), art('a2', { storyId: 's1' }), art('b1', { storyId: 's2' })];
    const m = fakeModels(stories, articles);
    const seen = [];
    const check = async (work) => {
        seen.push(...work.map((w) => w.story._id));
        return { results: work.map(() => ({ kind: 'report', stakes: 'normal', claims: [] })), calls: 1, errors: [] };
    };
    const now = new Date('2026-12-22T00:00:00Z');
    const r = await claims.claimCheckPending({ Article: m.Article, Story: m.Story, now, allowance: 2, check });
    assert.deepEqual(seen, ['s1'], 'unchanged s2 skipped, s3 has no articles');
    assert.equal(r.checked, 1);
    const set = m.writes[0].updateOne.update.$set.claimCheck;
    assert.equal(set.hash, claims.memberHash(['a1', 'a2']));
    assert.equal(set.checkedAt, now);

    const none = await claims.claimCheckPending({ Article: m.Article, Story: m.Story, now, allowance: 0, check });
    assert.equal(none.calls, 0);
});

test('claimsStep: spends within the daily budget and records usage', async () => {
    const counts = {};
    const usage = { getUsage: async () => 0, addUsage: async (name, n) => { counts[name] = n; } };
    const Story = require('../src/modules/stories/story.model');
    const m = fakeModels([{ _id: 's1', leadArticleId: 'a1' }], [art('a1', { storyId: 's1' })]);
    const restore = [Story.find, Story.bulkWrite];
    Story.find = m.Story.find;
    Story.bulkWrite = m.Story.bulkWrite;
    try {
        let allowanceSeen;
        const check = async (work, opts) => { allowanceSeen = opts.maxCalls; return { results: [{ kind: 'report', stakes: 'normal', claims: [] }], calls: 1, errors: [] }; };
        const cfg = { ...readConfig({}), verifyDailyBudget: 1440, verifyPerRunCap: 3 };
        const r = await claimsStep({ Article: m.Article, cfg, now: new Date('2026-12-22T20:00:00Z'), usage, check });
        assert.equal(allowanceSeen, 3, 'per-run cap');
        assert.equal(r.checked, 1);
        assert.equal(counts.verify, 1);
    } finally {
        [Story.find, Story.bulkWrite] = restore;
    }
});

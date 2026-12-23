const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreStory, scoreArticle, scorePending, inputsHash, applyVerdict, config } = require('../src/modules/verify/score');
const { runEval } = require('../scripts/verifyEval');

test('eval: every scenario case lands in its expected range', () => {
    const results = runEval();
    assert.ok(results.length >= 15);
    for (const r of results) assert.deepEqual(r.problems, [], r.name);
});

test('config: weights are sane (hiding needs a verdict, never AI alone)', () => {
    assert.ok(config.aiOnlyFloor > config.hideBelow, 'AI floor must sit above the hide line');
    assert.ok(config.verdicts.false.set < config.hideBelow, 'a false verdict hides');
    assert.ok(config.verdicts.misleading.cap > config.hideBelow, 'misleading is shown, not hidden');
    assert.ok(config.clamp[1] < 100, 'never 100%');
});

test('applyVerdict: set, cap, unknown', () => {
    assert.equal(applyVerdict(80, 'false', config), 2);
    assert.equal(applyVerdict(80, 'misleading', config), 30);
    assert.equal(applyVerdict(25, 'misleading', config), 25);
    assert.equal(applyVerdict(40, 'true', config), 97);
    assert.equal(applyVerdict(40, 'whatever', config), 40);
});

test('scoreStory: severest same-claim fact-check wins; reasons carry codes, params, urls', () => {
    const v = scoreStory({
        factChecks: [
            { relation: 'same', verdict: 'true', publisher: 'Factly' },
            { relation: 'same', verdict: 'false', publisher: 'BOOM', url: 'https://b' },
        ],
    }, [{ _id: 'a', sourceId: 'thehindu-national', sourceName: 'The Hindu', trust: 0.9 }]);
    assert.equal(v.score, 2);
    assert.equal(v.level, 'factcheck');
    assert.deepEqual(v.reasons[0], { code: 'factcheck_false', params: { publisher: 'BOOM' }, text: 'Rated false by BOOM', url: 'https://b' });
});

test('scoreStory: without a claim check, all members back the story (basic level)', () => {
    const v = scoreStory({}, [
        { _id: 'a', sourceId: 'thehindu-national', sourceName: 'The Hindu', trust: 0.9 },
        { _id: 'b', sourceId: 'ndtv-top', sourceName: 'NDTV', trust: 0.8 },
    ]);
    assert.equal(v.level, 'basic');
    assert.equal(v.score, 78);
    assert.equal(v.reasons[1].code, 'independent');
});

test('scoreArticle: outlet reputation only', () => {
    const v = scoreArticle({ sourceName: 'Oneindia Tamil', trust: 0.55 });
    assert.deepEqual([v.score, v.label, v.level], [52, 'medium', 'basic']);
    assert.deepEqual(v.reasons.map((r) => r.code), ['source', 'pending']);
    assert.equal(scoreArticle({ sourceName: 'X' }).score, 60, 'default trust');
});

test('inputsHash: changes with what the score depends on', () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const base = { updatedAt: new Date('2026-12-22T10:00:00Z'), firstSeen: new Date('2026-12-22T09:00:00Z') };
    const h = inputsHash(base, { now });
    assert.equal(inputsHash({ ...base }, { now }), h);
    assert.notEqual(inputsHash({ ...base, factChecks: [{}] }, { now }), h);
    assert.notEqual(inputsHash({ ...base, review: { verdict: 'false', at: now } }, { now }), h);
    assert.notEqual(inputsHash({ ...base, reports: { weight: 2 } }, { now }), h);
    assert.notEqual(inputsHash(base, { now: new Date('2026-12-22T16:00:00Z') }), h, 'crossing the single-source timer');
    assert.equal(inputsHash(base, { now: new Date('2026-12-22T14:00:00Z') }), h, 'no change before the timer');
});

test('scorePending: scores changed stories, copies onto articles, basic-scores loose articles', async () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const stories = [
        { _id: 's1', firstSeen: now, updatedAt: now },
        { _id: 's2', firstSeen: now, updatedAt: now },
        { _id: 's3', firstSeen: now, updatedAt: now }, // no members
    ];
    stories[1].verification = { hash: inputsHash(stories[1], { now }) }; // unchanged
    const members = [{ _id: 'a1', storyId: 's1', sourceId: 'thehindu-national', sourceName: 'The Hindu', trust: 0.9 }];
    const loose = [{ _id: 'x1', sourceName: 'NDTV', trust: 0.8 }];
    const storyOps = [];
    const articleOps = [];
    const chain = (rows) => { const q = { sort: () => q, limit: () => q, select: () => q, lean: async () => rows }; return q; };
    const Story = { find: () => chain(stories), bulkWrite: async (ops) => storyOps.push(...ops) };
    const Article = {
        find: (f) => chain(f.storyId?.$in ? members.filter((a) => f.storyId.$in.includes(a.storyId)) : loose),
        bulkWrite: async (ops) => articleOps.push(...ops),
    };
    const r = await scorePending({ Article, Story, now });
    assert.deepEqual([r.stories, r.scored, r.basicArticles], [3, 1, 1]);
    const v = storyOps[0].updateOne.update.$set.verification;
    assert.equal(storyOps[0].updateOne.filter._id, 's1');
    assert.equal(v.score, 70);
    assert.equal(v.version, config.version);
    assert.ok(v.hash);
    assert.deepEqual(articleOps[0].updateMany.update.$set.credibility, { score: 70, label: 'medium', level: 'basic', checkedAt: now });
    assert.deepEqual(articleOps[1].updateOne.update.$set.credibility, { score: 65, label: 'medium', level: 'basic', checkedAt: now });
});

test('core claim: the one the most independent voices back, not simply the first', () => {
    const owners = new Map([['hindu', 'the-hindu-group'], ['bl', 'the-hindu-group'], ['toi', 'times-group'], ['ht', 'ht-media'], ['ndtv', 'ndtv']]);
    const m = (id, sourceId, name) => ({ _id: id, sourceId, sourceName: name, trust: 0.8 });
    const members = [m('a', 'hindu', 'The Hindu'), m('b', 'bl', 'BusinessLine'), m('c', 'toi', 'TOI'), m('d', 'ht', 'HT'), m('e', 'ndtv', 'NDTV')];
    const now = new Date('2026-12-23T12:00:00Z');
    const base = { firstSeen: new Date(now - 8 * 3600e3) };
    // Live blog: claim 1 only one owner group (Hindu + BusinessLine) reports; claim 2 four independent outlets.
    const blog = { ...base, claimCheck: { stakes: 'high', kind: 'report', claims: [
        { text: 'Three GST bills introduced', supports: ['a', 'b'], contradicts: [] },
        { text: 'Both Houses adjourned over protests', supports: ['a', 'c', 'd', 'e'], contradicts: [] },
    ] } };
    const v = scoreStory(blog, members, { now, owners });
    const codes = v.reasons.map((r) => r.code);
    assert.ok(codes.includes('independent'), 'counted as corroborated');
    assert.ok(!codes.includes('single'));
    assert.ok(!codes.includes('unconfirmed'), 'no single-source penalty for a widely covered story');
    assert.equal(v.reasons.find((r) => r.code === 'independent').params.count, 4);

    // Genuinely single-sourced serious claim still gets flagged.
    const lone = { ...base, claimCheck: { stakes: 'high', kind: 'report', claims: [
        { text: 'Bridge collapsed', supports: ['a', 'b'], contradicts: [] },
    ] } };
    const w = scoreStory(lone, members, { now, owners }).reasons.map((r) => r.code);
    assert.ok(w.includes('single') && w.includes('unconfirmed'));

    // Ties keep the first claim; claims with no listed supporters never win.
    const tie = { ...base, claimCheck: { stakes: 'normal', kind: 'report', claims: [
        { text: 'first', supports: ['a', 'c'], contradicts: [] },
        { text: 'second', supports: ['d', 'e'], contradicts: [] },
        { text: 'nobody', supports: [], contradicts: [] },
    ] } };
    assert.equal(scoreStory(tie, members, { now, owners }).reasons.find((r) => r.code === 'source').params.source, 'The Hindu');
});

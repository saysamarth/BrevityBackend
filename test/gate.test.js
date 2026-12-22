const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../src/modules/verify/gate');
const { buildFeedQuery, toApiArticle } = require('../src/modules/feed/feed.controller');
const { isBreaking } = require('../src/modules/notify/breaking');
const { toApiVerification } = require('../src/modules/stories/story.controller');
const { scoreCandidate } = require('../src/modules/feed/ranker');
const { renderSharePage } = require('../src/modules/share/sharePage');
const { renderSources } = require('../src/modules/chat/prompt');

function withEnv(env, fn) {
    const saved = {};
    for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
    try { return fn(); } finally { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}
const OFF = { VERIFY_SHOW: undefined, VERIFY_ENFORCE: undefined };
const SHOW = { VERIFY_SHOW: 'true', VERIFY_ENFORCE: undefined };
const ENFORCE = { VERIFY_SHOW: undefined, VERIFY_ENFORCE: 'true' };

test('shadow mode (default): nothing changes for readers', () => withEnv(OFF, () => {
    assert.deepEqual(gate.visibleFilter(), {});
    assert.equal(gate.storyVisible({}), true);
    assert.equal(gate.apiCredibility({ credibility: { score: 2, label: 'false', level: 'factcheck' } }), undefined);
    assert.equal(gate.pushWorthy({}), true);
    assert.equal(buildFeedQuery({}).filter['credibility.score'], undefined);
    assert.equal(toApiArticle({ _id: 'a', credibility: { score: 80 } }).credibility, null);
}));

test('VERIFY_SHOW: scores go to the app, nothing hidden yet', () => withEnv(SHOW, () => {
    assert.deepEqual(gate.visibleFilter(), {});
    assert.deepEqual(toApiArticle({ _id: 'a', credibility: { score: 82, label: 'high', level: 'full', checkedAt: new Date() } }).credibility, { score: 82, label: 'high', level: 'full' });
    assert.equal(toApiArticle({ _id: 'a' }).credibility, null);
}));

test('VERIFY_ENFORCE: feeds show only scored articles above the hide line', () => withEnv(ENFORCE, () => {
    assert.deepEqual(gate.visibleFilter(), { 'credibility.score': { $gt: gate.hideBelow } });
    assert.deepEqual(buildFeedQuery({}).filter['credibility.score'], { $gt: 8 });
    assert.equal(gate.storyVisible({ verification: { score: 2 } }), false);
    assert.equal(gate.storyVisible({ verification: { score: 40 } }), true);
    assert.equal(gate.storyVisible({}), false, 'unscored stories wait');
    assert.ok(gate.apiCredibility({ credibility: { score: 50 } }), 'enforcing also shows');
}));

test('pushWorthy: credible score and two independent voices (or official/confirmed)', () => withEnv(ENFORCE, () => {
    const story = (score, independentSources, codes = [], label = 'high') => ({ independentSources, verification: { score, label, reasons: codes.map((code) => ({ code })) } });
    assert.equal(gate.pushWorthy(story(85, 3)), true);
    assert.equal(gate.pushWorthy(story(85, 1)), false, 'single voice');
    assert.equal(gate.pushWorthy(story(85, 1, ['official'])), true, 'official source');
    assert.equal(gate.pushWorthy(story(65, 4)), false, 'below 70');
    assert.equal(gate.pushWorthy(story(65, 4), { minScore: 60 }), true);
    assert.equal(gate.pushWorthy(story(90, 3, [], 'opinion')), false, 'never push opinion');
    assert.equal(gate.pushWorthy({}), false, 'unscored');
}));

test('isBreaking: enforcement blocks spread-out but unconfirmed stories', () => {
    const cfg = { minSources: 5, minVelocity: 0.8, maxAgeHours: 8, perDay: 3, perRun: 1, minCredibility: 70 };
    const now = new Date('2026-12-22T12:00:00Z');
    const s = { sourceCount: 6, velocity: 1, firstSeen: new Date(now - 3600e3), independentSources: 1, verification: { score: 65, label: 'medium', reasons: [] } };
    assert.equal(withEnv(OFF, () => isBreaking(s, cfg, now)), true);
    assert.equal(withEnv(ENFORCE, () => isBreaking(s, cfg, now)), false);
    assert.equal(withEnv(ENFORCE, () => isBreaking({ ...s, independentSources: 4, verification: { score: 90, label: 'high', reasons: [] } }, cfg, now)), true);
});

test('ranker: credibility replaces outlet trust', () => {
    const base = { publishedAt: new Date(), trust: 0.9 };
    const low = scoreCandidate({ ...base, credibility: { score: 20 } }, {}).parts.credibility;
    const high = scoreCandidate({ ...base, credibility: { score: 95 } }, {}).parts.credibility;
    assert.equal(low, 0.2);
    assert.equal(high, 0.95);
    assert.equal(scoreCandidate(base, {}).parts.credibility, 0.9, 'falls back to trust');
    assert.ok(scoreCandidate({ ...base, credibility: { score: 95 } }, {}).score > scoreCandidate({ ...base, credibility: { score: 20 } }, {}).score);
});

test('story verification for the app: reasons and only same/debunk fact-checks', () => {
    const v = toApiVerification({
        voices: ['bbc', 'wire:pti'],
        verification: { score: 2, label: 'false', level: 'factcheck', checkedAt: new Date(0), reasons: [{ code: 'factcheck_false', text: 'Rated false by BOOM', params: { publisher: 'BOOM' }, url: 'https://b' }] },
        factChecks: [
            { relation: 'same', publisher: 'BOOM', verdict: 'false', claim: 'c', url: 'https://b' },
            { relation: 'related', publisher: 'Factly', verdict: 'false', claim: 'd', url: 'https://f' },
        ],
    });
    assert.equal(v.score, 2);
    assert.deepEqual(v.reasons[0], { code: 'factcheck_false', text: 'Rated false by BOOM', params: { publisher: 'BOOM' }, url: 'https://b' });
    assert.deepEqual(v.factChecks.map((f) => f.publisher), ['BOOM']);
    assert.deepEqual(v.voices, ['bbc', 'wire:pti']);
    assert.equal(toApiVerification({}), null);
});

test('share page: credibility pill, false warning, escaped', () => {
    const article = { title: 'T', url: 'https://x', sourceName: 'S' };
    assert.match(renderSharePage({ article, pageUrl: 'https://p', credibility: { score: 82.4, label: 'high' } }), /<p class="cred">82% credible · BlyFt check<\/p>/);
    assert.match(renderSharePage({ article, pageUrl: 'https://p', credibility: { score: 2, label: 'false' } }), /class="cred false">Rated false/);
    assert.doesNotMatch(renderSharePage({ article, pageUrl: 'https://p' }), /class="cred/);
});

test('chat: the verification note goes with the article being discussed', () => {
    const out = renderSources([{ title: 'T', sourceName: 'S', description: 'D', verification: { score: 35, reasons: ['Outlets differ: deaths 6 vs 40'] } }, { title: 'U', sourceName: 'V', description: 'E' }]);
    assert.match(out, /Verification note \(BlyFt credibility check\): 35% credible; Outlets differ: deaths 6 vs 40\./);
    assert.equal((out.match(/Verification note/g) || []).length, 1);
});

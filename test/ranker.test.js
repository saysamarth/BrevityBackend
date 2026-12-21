const test = require('node:test');
const assert = require('node:assert/strict');
const { rank, scoreCandidate, mmrSelect, explain, likeness, seededRandom } = require('../src/modules/feed/ranker');
const { normalize } = require('../src/modules/ingest/embedder');

const NOW = new Date('2026-12-22T12:00:00Z');
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600e3);

// 3-d toy embedding space: x = cricket, y = politics, z = business.
const CRICKET = normalize([1, 0.35, 0.35]);
const POLITICS = normalize([0.35, 1, 0.35]);
const BUSINESS = normalize([0.35, 0.35, 1]);
const toy = (vec, opts = {}) => ({ embedding: vec, publishedAt: hoursAgo(2), trust: 0.8, ...opts });
const OPTS = { cosBaseline: 0.55, cosSpan: 0.3, freshHalfLifeH: 12, lambda: 0.75, window: 10, maxPerCategory: 4, maxPerSource: 3, exploreEvery: 10 };

test('likeness: maps cosine onto -1..1 around the baseline, 0 when unknown', () => {
    assert.equal(likeness(null, CRICKET), 0);
    assert.equal(likeness(CRICKET, CRICKET), 1);
    assert.ok(likeness(CRICKET, POLITICS) < likeness(CRICKET, CRICKET));
});

test('scoreCandidate: a cricket lover scores cricket above politics', () => {
    const profile = { posVec: CRICKET, categoryAff: [{ k: 'sports', v: 6 }] };
    const cricket = scoreCandidate(toy(CRICKET, { category: 'sports' }), profile, { now: NOW });
    const politics = scoreCandidate(toy(POLITICS, { category: 'politics' }), profile, { now: NOW });
    assert.ok(cricket.score > politics.score + 0.2);
    assert.ok(cricket.parts.category > 0.8);
});

test('scoreCandidate: disliked content, staleness and home state', () => {
    const profile = { negVec: POLITICS, prefs: { state: 'IN-KA' } };
    const disliked = scoreCandidate(toy(POLITICS), profile, { now: NOW }).score;
    const neutral = scoreCandidate(toy(BUSINESS), profile, { now: NOW }).score;
    assert.ok(disliked < neutral);
    const old = scoreCandidate(toy(BUSINESS, { publishedAt: hoursAgo(48) }), profile, { now: NOW }).score;
    assert.ok(old < neutral, 'fresher first');
    const local = scoreCandidate(toy(BUSINESS, { state: 'IN-KA' }), profile, { now: NOW });
    assert.equal(local.parts.local, 1);
});

test('scoreCandidate: story heat grows with sources and fades with time', () => {
    const hot = scoreCandidate(toy(BUSINESS, { story: { sourceCount: 6, lastSeen: hoursAgo(1) } }), {}, { now: NOW }).parts.heat;
    const cold = scoreCandidate(toy(BUSINESS, { story: { sourceCount: 6, lastSeen: hoursAgo(48) } }), {}, { now: NOW }).parts.heat;
    const single = scoreCandidate(toy(BUSINESS, { story: { sourceCount: 1, lastSeen: hoursAgo(1) } }), {}, { now: NOW }).parts.heat;
    assert.ok(hot > 0.9 && cold < 0.3 && single === 0);
});

test('mmrSelect: one article per story, category/source caps per window', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
        _id: `a${i}`, score: 1 - i * 0.01, storyId: i < 5 ? 'big-story' : `s${i}`,
        category: i < 12 ? 'sports' : 'business', sourceName: i % 2 ? 'P' : 'Q',
    }));
    const picked = mmrSelect(items, { k: 10, options: { ...OPTS, exploreEvery: 0 } });
    assert.equal(picked.filter((p) => p.storyId === 'big-story').length, 1);
    assert.ok(picked.filter((p) => p.category === 'sports').length <= 4);
    for (const src of ['P', 'Q']) assert.ok(picked.filter((p) => p.sourceName === src).length <= 6);
});

test('mmrSelect: near-duplicates are spread out by similarity', () => {
    const items = [
        { _id: 'a', score: 1.0, embedding: CRICKET },
        { _id: 'b', score: 0.99, embedding: CRICKET },
        { _id: 'c', score: 0.9, embedding: BUSINESS },
    ];
    const picked = mmrSelect(items, { k: 3, options: { ...OPTS, exploreEvery: 0, lambda: 0.5 } });
    assert.deepEqual(picked.map((p) => p._id), ['a', 'c', 'b']);
});

test('mmrSelect: every 10th slot explores, deterministically per seed', () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ _id: `x${i}`, score: 1 - i * 0.01 }));
    const a = mmrSelect(items, { k: 20, seed: 'u:1' });
    const b = mmrSelect(items, { k: 20, seed: 'u:1' });
    assert.deepEqual(a.map((p) => p._id), b.map((p) => p._id));
    assert.equal(a.filter((p) => p.explore).length, 2);
    assert.ok(a[9].explore && a[19].explore);
    assert.notEqual(seededRandom('a'), seededRandom('b'));
});

test('rank: cricket fan gets cricket first, keeps diversity and explains why', () => {
    const profile = {
        posVec: CRICKET,
        categoryAff: [{ k: 'sports', v: 7 }],
        entityAff: [{ k: 'Virat Kohli', v: 4 }],
    };
    const candidates = [
        ...Array.from({ length: 8 }, (_, i) => toy(CRICKET, { _id: `c${i}`, category: 'sports', sourceName: `S${i % 4}`, entities: i === 0 ? [{ name: 'Virat Kohli' }] : [] })),
        ...Array.from({ length: 8 }, (_, i) => toy(POLITICS, { _id: `p${i}`, category: 'politics', sourceName: `S${i % 4}` })),
        ...Array.from({ length: 8 }, (_, i) => toy(BUSINESS, { _id: `b${i}`, category: 'business', sourceName: `S${i % 4}` })),
    ];
    const out = rank(candidates, profile, { now: NOW, k: 12, seed: 's' });
    assert.equal(out.length, 12);
    assert.equal(out[0].category, 'sports');
    assert.ok(out.slice(0, 4).every((a) => a.category === 'sports'), 'top of feed is cricket');
    assert.ok(out.some((a) => a.category !== 'sports'), 'but not only cricket');
    const kohli = out.find((a) => a._id === 'c0');
    assert.deepEqual(kohli.reason, { type: 'entity', label: 'Virat Kohli', text: 'Because you follow Virat Kohli' });
    assert.ok(out.every((a) => a.reason?.text));
});

test('explain: trending, local and latest fallbacks', () => {
    assert.equal(explain({ story: { sourceCount: 7 } }, { heat: 0.9, entity: 0, pos: 0, category: 0, source: 0, local: 0 }, {}).text, 'Trending · 7 sources');
    assert.equal(explain({ state: 'IN-KA' }, { heat: 0, entity: 0, pos: 0, category: 0, source: 0, local: 1 }, {}).text, 'In Karnataka');
    assert.equal(explain({ category: 'health' }, { heat: 0, entity: 0, pos: 0, category: 0, source: 0, local: 0 }, {}).text, 'Latest in Health');
    assert.equal(explain({ explore: true }, {}, {}).type, 'explore');
});

test('calibrate: median → 0, p90 → 1; null for tiny sets', () => {
    const { calibrate } = require('../src/modules/feed/ranker');
    assert.equal(calibrate(CRICKET, [toy(CRICKET)]), null);
    const many = Array.from({ length: 40 }, (_, i) => toy(normalize([1, 0.2 + i * 0.05, 0.3])));
    const norm = calibrate(CRICKET, many);
    assert.ok(norm.baseline > 0 && norm.span >= 0.02);
    const mid = many[20];
    assert.ok(Math.abs(likeness(CRICKET, mid.embedding, undefined, norm)) < 0.2);
});

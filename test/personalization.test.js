const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { applyEvents, validateEvents, recordEvents, emaAlpha } = require('../src/modules/personalization/profile.service');
const { eventWeight } = require('../src/modules/personalization/weights');
const { cosine } = require('../src/modules/ingest/embedder');

const NOW = new Date('2026-12-22T12:00:00Z');
const id = () => new mongoose.Types.ObjectId().toString();

test('eventWeight: explicit types and dwell-derived view weight', () => {
    assert.equal(eventWeight({ type: 'like' }), 3);
    assert.equal(eventWeight({ type: 'dislike' }), -3);
    assert.equal(eventWeight({ type: 'view', dwellMs: 20000 }), 1);
    assert.equal(eventWeight({ type: 'view', dwellMs: 800 }), -1);
    assert.equal(eventWeight({ type: 'view', dwellMs: 6000 }), 0);
    assert.equal(eventWeight({ type: 'view' }), 0);
    assert.equal(eventWeight({ type: 'hide_source' }), 0);
});

test('emaAlpha grows with weight', () => {
    assert.ok(Math.abs(emaAlpha(1) - 0.1) < 1e-9);
    assert.ok(emaAlpha(3) > emaAlpha(2));
});

test('applyEvents: likes pull posVec toward the article, dislikes build negVec', () => {
    const cricket = id();
    const politics = id();
    const arts = new Map([
        [cricket, { embedding: [1, 0, 0], category: 'sports', sourceName: 'ESPNcricinfo', entities: [{ name: 'Virat Kohli' }] }],
        [politics, { embedding: [0, 1, 0], category: 'politics', sourceName: 'X' }],
    ]);
    const first = applyEvents({}, [{ articleId: cricket, type: 'like', at: NOW }], arts, NOW);
    assert.deepEqual(first.posVec, [1, 0, 0], 'first positive = the article');

    const second = applyEvents({ ...first, posVec: [0, 0, 1] }, [
        { articleId: cricket, type: 'like', at: NOW },
        { articleId: politics, type: 'dislike', at: NOW },
    ], arts, NOW);
    assert.ok(cosine(second.posVec, [1, 0, 0]) > 0.2, 'moved toward cricket');
    assert.ok(Math.abs(Math.hypot(...second.posVec) - 1) < 1e-9, 'unit length');
    assert.deepEqual(second.negVec, [0, 1, 0]);
    assert.equal(second.categoryAff.find((a) => a.k === 'sports').v, 6);
    assert.equal(second.categoryAff.find((a) => a.k === 'politics').v, -3);
    assert.equal(second.entityAff.find((a) => a.k === 'Virat Kohli').v, 3);
    assert.equal(second.seen.length, 2);
});

test('applyEvents: affinities decay with a 30-day half-life and are clamped', () => {
    const a = id();
    const arts = new Map([[a, { category: 'sports' }]]);
    const old = { categoryAff: [{ k: 'sports', v: 8 }], updatedAt: new Date(NOW.getTime() - 30 * 864e5) };
    const out = applyEvents(old, [{ articleId: a, type: 'like', at: NOW }], arts, NOW);
    assert.equal(out.categoryAff[0].v, 7, '8 → 4 after a half-life, +3');
    const big = applyEvents({ categoryAff: [{ k: 'sports', v: 9 }] }, [{ articleId: a, type: 'like', at: NOW }], arts, NOW);
    assert.equal(big.categoryAff[0].v, 10);
});

test('applyEvents: hide_source and not_interested become hard filters; seen is capped and newest first', () => {
    const a = id();
    const arts = new Map([[a, { category: 'crime', sourceName: 'Tabloid' }]]);
    const out = applyEvents({}, [
        { articleId: a, type: 'hide_source', at: NOW },
        { articleId: a, type: 'not_interested', at: NOW },
    ], arts, NOW);
    assert.deepEqual(out.hiddenSources, ['Tabloid']);
    assert.deepEqual(out.mutedCategories, ['crime']);
    assert.equal(out.categoryAff[0].v, -2);

    const many = Array.from({ length: 520 }, (_, i) => ({ id: new mongoose.Types.ObjectId(), at: new Date(NOW.getTime() - (i + 1) * 1000) }));
    const capped = applyEvents({ seen: many }, [{ articleId: a, type: 'view', dwellMs: 5000, at: NOW }], arts, NOW);
    assert.equal(capped.seen.length, 500);
    assert.equal(String(capped.seen[0].id), a);
});

test('validateEvents: accepts ids or urls, rejects bad input', () => {
    const good = id();
    const { valid, errors } = validateEvents([
        { articleId: good, type: 'view', dwellMs: 4000 },
        { url: 'https://example.com/a', type: 'share' },
        { articleId: 'nope', type: 'like' },
        { articleId: good, type: 'teleport' },
        { articleId: good, type: 'view', dwellMs: -5 },
        { articleId: good, type: 'view', at: '2020-01-01' },
    ], { now: NOW });
    assert.equal(valid.length, 2);
    assert.equal(errors.length, 4);
    assert.equal(validateEvents('x').errors[0], 'events must be an array');
    assert.match(validateEvents(new Array(101).fill({}), { now: NOW }).errors[0], /at most 100/);
});

test('recordEvents: resolves urls, stores events, upserts profile', async () => {
    const a = new mongoose.Types.ObjectId();
    const inserted = [];
    let upsert;
    const Article = { find: () => ({ select: () => ({ lean: async () => [{ _id: a, url: 'https://e/1', embedding: [0, 1], category: 'sports' }] }) }) };
    const Event = { insertMany: async (docs) => inserted.push(...docs) };
    const Profile = {
        findById: () => ({ select: () => ({ lean: async () => null }) }),
        updateOne: async (q, u, o) => { upsert = { q, u, o }; },
    };
    const res = await recordEvents({
        userId: 'u1', now: NOW, Article, Event, Profile,
        events: [{ url: 'https://e/1', type: 'share', at: NOW }, { url: 'https://e/unknown', type: 'share', at: NOW }],
    });
    assert.deepEqual(res, { stored: 1, unknownArticles: 1 });
    assert.equal(inserted[0].weight, 3);
    assert.equal(String(inserted[0].articleId), String(a));
    assert.deepEqual(upsert.u.$set.posVec, [0, 1]);
    assert.equal(upsert.o.upsert, true);
});

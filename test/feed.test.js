const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFeedQuery, toApiArticle, CATEGORY_MAP, MAX_PAGE_SIZE } = require('../src/modules/feed/feed.controller');
const { loadSourceConfigs } = require('../src/providers/sources');

const NOW = new Date('2026-12-21T12:00:00Z');

test('buildFeedQuery: defaults to general English, page 1 of 20', () => {
    const q = buildFeedQuery({}, NOW);
    assert.deepEqual(q.filter, { origin: 'ingest', lang: 'en', publishedAt: { $lte: NOW }, urlToImage: { $nin: [null, ''] } });
    assert.equal('urlToImage' in buildFeedQuery({ requireImage: 'false' }, NOW).filter, false);
    assert.equal(q.page, 1);
    assert.equal(q.pageSize, 20);
    assert.equal(q.skip, 0);
});

test('buildFeedQuery: category mapping, multiple langs, paging clamps', () => {
    const q = buildFeedQuery({ category: 'Politics', lang: 'en,hi', page: '3', pageSize: '500' }, NOW);
    assert.deepEqual(q.filter.category, { $in: ['politics', 'national', 'government'] });
    assert.deepEqual(q.filter.lang, { $in: ['en', 'hi'] });
    assert.equal(q.pageSize, MAX_PAGE_SIZE);
    assert.equal(q.skip, 2 * MAX_PAGE_SIZE);
    assert.equal(buildFeedQuery({ category: 'sports' }, NOW).filter.category, 'sports');
    assert.equal(buildFeedQuery({ page: '-4', pageSize: 'abc' }, NOW).page, 1);
});

test('buildFeedQuery: rejects bad input with status 400', () => {
    assert.throws(() => buildFeedQuery({ category: 'gossip' }), (e) => e.status === 400 && /Unknown category/.test(e.message));
    assert.throws(() => buildFeedQuery({ category: 'toString' }), (e) => e.status === 400);
    assert.throws(() => buildFeedQuery({ lang: 'english' }), (e) => e.status === 400);
    assert.throws(() => buildFeedQuery({ lang: '$ne' }), (e) => e.status === 400);
});

test('every app tab maps to categories that some enabled feed provides', () => {
    const provided = new Set(loadSourceConfigs().filter((c) => c.enabled !== false && c.lang === 'en').map((c) => c.category));
    for (const tab of ['technology', 'sports', 'entertainment', 'business', 'health', 'politics']) {
        assert.ok(CATEGORY_MAP[tab].some((c) => provided.has(c)), `no English feed for tab "${tab}"`);
    }
});

test('toApiArticle: NewsAPI-compatible shape the app parses', () => {
    const a = toApiArticle({
        _id: 'abc', title: 'T', url: 'https://u', publishedAt: NOW, sourceId: 'thehindu-national',
        sourceName: 'The Hindu', lang: 'en', category: 'national', description: 'D',
    });
    assert.deepEqual(a.source, { id: 'thehindu-national', name: 'The Hindu' });
    assert.equal(a.content, 'D');
    assert.equal(a.urlToImage, null);
    assert.equal(a.id, 'abc');
    assert.equal('embedding' in a, false);
});

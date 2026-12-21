const test = require('node:test');
const assert = require('node:assert/strict');
const { trendScore, pickCard } = require('../src/modules/stories/story.controller');

const NOW = new Date('2026-12-22T12:00:00Z');
const ago = (h) => new Date(NOW.getTime() - h * 3600e3);

test('trendScore: more publishers and recency win; old big stories fade', () => {
    const fresh5 = trendScore({ sourceCount: 5, lastSeen: ago(1) }, NOW);
    const old9 = trendScore({ sourceCount: 9, lastSeen: ago(24) }, NOW);
    const fresh2 = trendScore({ sourceCount: 2, lastSeen: ago(1) }, NOW);
    assert.ok(fresh5 > old9 && fresh5 > fresh2);
    assert.ok(trendScore({ sourceCount: 2, lastSeen: ago(1), velocity: 1 }, NOW) > fresh2);
});

test('pickCard: preferred language, then image, then trust, then newest', () => {
    const arts = [
        { _id: 1, lang: 'en', urlToImage: 'x', trust: 0.9, publishedAt: ago(3) },
        { _id: 2, lang: 'hi', urlToImage: null, trust: 0.95, publishedAt: ago(1) },
        { _id: 3, lang: 'hi', urlToImage: 'y', trust: 0.8, publishedAt: ago(2) },
        { _id: 4, lang: 'hi', urlToImage: 'z', trust: 0.8, publishedAt: ago(1) },
    ];
    assert.equal(pickCard(arts, ['hi', 'en'])._id, 4);
    assert.equal(pickCard(arts, ['en', 'hi'])._id, 1);
});

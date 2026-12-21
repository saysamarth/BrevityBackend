const test = require('node:test');
const assert = require('node:assert/strict');
const { extractOgImage, fillMissingImages, pool } = require('../src/modules/ingest/ogImage');

test('extractOgImage: og:image in either attribute order, entities decoded', () => {
    const a = '<head><meta property="og:image" content="https://img.example.com/a.jpg?w=1&amp;h=2"></head>';
    const b = "<meta content='https://img.example.com/b.jpg' property='og:image' />";
    assert.equal(extractOgImage(a, 'https://x.com/p'), 'https://img.example.com/a.jpg?w=1&h=2');
    assert.equal(extractOgImage(b, 'https://x.com/p'), 'https://img.example.com/b.jpg');
});

test('extractOgImage: falls back to twitter:image, resolves relative, upgrades http', () => {
    assert.equal(
        extractOgImage('<meta name="twitter:image" content="/img/c.png">', 'https://news.example.in/story/1'),
        'https://news.example.in/img/c.png',
    );
    assert.equal(extractOgImage('<meta property="og:image" content="http://cdn.example/d.jpg">', 'https://x'), 'https://cdn.example/d.jpg');
});

test('extractOgImage: rejects generic site images and junk', () => {
    const generic = '<meta name="twitter:image" content="https://www.thehindu.com/theme/images/og-image.png">';
    assert.equal(extractOgImage(generic, 'https://www.thehindu.com/x'), null);
    assert.equal(extractOgImage('<meta property="og:image" content="https://s.example/logo.png">', 'https://s.example'), null);
    assert.equal(extractOgImage('<meta property="og:image" content="data:image/png;base64,xx">', 'https://s.example'), null);
    assert.equal(extractOgImage('<html>no tags</html>', 'https://s.example'), null);
    assert.equal(extractOgImage('', 'https://s.example'), null);
});

test('pool: runs everything with bounded concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const seen = [];
    await pool([1, 2, 3, 4, 5, 6, 7], 3, async (x) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        seen.push(x);
        inFlight--;
    });
    assert.equal(peak, 3);
    assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test('fillMissingImages: queries recent image-less articles, marks every one checked', async () => {
    const now = new Date('2026-12-22T00:00:00Z');
    let query;
    let ops;
    const docs = [
        { _id: 'a', url: 'https://ok.example/1' },
        { _id: 'b', url: 'https://blocked.example/2' },
        { _id: 'c', url: 'https://noimg.example/3' },
    ];
    const Article = {
        find(q) {
            query = q;
            const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: async () => docs };
            return chain;
        },
        async bulkWrite(o) { ops = o; },
    };
    const fetchHtml = async (url) => {
        if (url.includes('blocked')) throw new Error('403');
        if (url.includes('noimg')) return '<head></head>';
        return '<meta property="og:image" content="https://cdn.example/1.jpg">';
    };

    const res = await fillMissingImages({ Article, now, skipSources: ['pib-hi'], fetchHtml });

    assert.deepEqual(res, { checked: 3, found: 1 });
    assert.deepEqual(query.sourceId, { $nin: ['pib-hi'] });
    assert.deepEqual(query.imageCheckedAt, { $exists: false });
    assert.equal(ops.length, 3);
    assert.deepEqual(ops[0].updateOne.update.$set, { imageCheckedAt: now, urlToImage: 'https://cdn.example/1.jpg' });
    assert.deepEqual(ops[1].updateOne.update.$set, { imageCheckedAt: now });
});

test('fillMissingImages: perRunCap 0 disables it', async () => {
    assert.deepEqual(await fillMissingImages({ Article: null, perRunCap: 0 }), { checked: 0, found: 0 });
});

const test = require('node:test');
const assert = require('node:assert/strict');

const Article = require('../src/modules/news/article.model');
const { upsertRawItems, buildUpsertOps, toArticleDoc } = require('../src/modules/news/article.store');

const NOW = new Date('2026-12-21T10:00:00Z');
const raw = (over = {}) => ({
    sourceId: 'thehindu-national',
    sourceName: 'The Hindu',
    url: 'https://www.thehindu.com/news/a.ece',
    title: 'ISRO launches satellite',
    description: 'Short summary',
    imageUrl: 'https://img/a.jpg',
    author: null,
    publishedAt: new Date('2026-12-21T08:00:00Z'),
    lang: 'en',
    region: 'IN',
    categoryHint: 'national',
    trust: 0.9,
    ...over,
});

test('toArticleDoc: maps RawItem and sets 30-day expiry', () => {
    const doc = toArticleDoc(raw(), { now: NOW });
    assert.equal(doc.urlToImage, 'https://img/a.jpg');
    assert.equal(doc.category, 'national');
    assert.equal(doc.origin, 'ingest');
    assert.equal(doc.expiresAt.toISOString(), '2027-01-20T10:00:00.000Z');
    assert.equal(doc.author, undefined);
    // Missing date falls back to ingest time; missing image is null.
    const sparse = toArticleDoc(raw({ publishedAt: null, imageUrl: null, description: '' }), { now: NOW });
    assert.equal(sparse.publishedAt, NOW);
    assert.equal(sparse.urlToImage, null);
});

test('ingested doc passes schema validation without image/description', () => {
    const doc = new Article(toArticleDoc(raw({ imageUrl: null, description: '' }), { now: NOW }));
    assert.equal(doc.validateSync(), undefined);
});

test('schema: TTL index only on expiresAt, url stays unique', () => {
    const idx = Article.schema.indexes();
    assert.ok(idx.some(([k, o]) => k.expiresAt === 1 && o.expireAfterSeconds === 0));
    assert.ok(idx.some(([k, o]) => k.url === 1 && o.unique));
    // A user-created article has no expiresAt, so the TTL never touches it.
    assert.equal(new Article({ title: 't', url: 'https://u', publishedAt: NOW, sourceName: 's' }).expiresAt, undefined);
});

test('buildUpsertOps: dedupes by url, skips unusable, never overwrites', () => {
    const ops = buildUpsertOps([raw(), raw({ sourceId: 'thehindu-business' }), raw({ url: '' }), raw({ url: 'https://b', title: '' })], { now: NOW });
    assert.equal(ops.length, 1);
    const { filter, update, upsert } = ops[0].updateOne;
    assert.deepEqual(filter, { url: raw().url });
    assert.equal(upsert, true);
    assert.deepEqual(Object.keys(update), ['$setOnInsert']);
    assert.equal(update.$setOnInsert.sourceId, 'thehindu-national');
});

test('upsertRawItems: batches and reports inserted vs existing', async () => {
    const calls = [];
    const model = {
        async bulkWrite(ops, opts) {
            calls.push({ n: ops.length, opts });
            return { upsertedCount: ops.length - 1, matchedCount: 1 };
        },
    };
    const items = Array.from({ length: 5 }, (_, i) => raw({ url: `https://x/${i}` }));
    const res = await upsertRawItems(items, { model, batchSize: 2, now: NOW });
    assert.deepEqual(calls.map((c) => c.n), [2, 2, 1]);
    assert.equal(calls[0].opts.ordered, false);
    assert.deepEqual(res, { received: 5, unique: 5, inserted: 2, existing: 3 });
});

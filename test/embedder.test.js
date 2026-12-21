const test = require('node:test');
const assert = require('node:assert/strict');
const { embedItems, embeddingText, normalize, cosine, MAX_TEXT_CHARS } = require('../src/modules/ingest/embedder');
const { vectorIndexDefinition } = require('../src/modules/ingest/vectorIndex');

const fakeLLM = (impl) => ({ calls: [], async embed(texts, opts) { this.calls.push({ texts, opts }); return impl(texts, this.calls.length); } });
const llmError = (code) => Object.assign(new Error(code), { code });

test('embeddingText: title + description, deduped, capped', () => {
    assert.equal(embeddingText({ title: 'A', description: 'B' }), 'A\nB');
    assert.equal(embeddingText({ title: 'Same', description: 'Same' }), 'Same');
    assert.equal(embeddingText({ title: 'x'.repeat(5000) }).length, MAX_TEXT_CHARS);
    assert.equal(embeddingText({}), '');
});

test('normalize + cosine', () => {
    const v = normalize([3, 4]);
    assert.deepEqual(v, [0.6, 0.8]);
    assert.ok(Math.abs(cosine(v, v) - 1) < 1e-12);
    assert.deepEqual(normalize([0, 0]), [0, 0]);
});

test('embedItems: batches, normalises, keeps order, skips empty text', async () => {
    const llm = fakeLLM((texts) => texts.map((t) => [t.length, 0]));
    const items = [{ title: 'aa' }, { title: '' }, { title: 'bbb' }, { title: 'c' }];
    const res = await embedItems(items, { llm, batchSize: 2 });
    assert.deepEqual(llm.calls.map((c) => c.texts), [['aa', 'bbb'], ['c']]);
    assert.equal(llm.calls[0].opts.taskType, 'RETRIEVAL_DOCUMENT');
    assert.deepEqual(res.vectors, [[1, 0], null, [1, 0], [1, 0]]);
    assert.equal(res.embedded, 3);
    assert.equal(res.failed, 0); // empty-text items are skipped, not failures
    assert.equal(res.deferred, 0);
});

test('embedItems: retries rate limits with backoff, then succeeds', async () => {
    const waits = [];
    const llm = fakeLLM((texts, n) => { if (n < 3) throw llmError('rate_limited'); return texts.map(() => [1]); });
    const res = await embedItems([{ title: 'a' }], { llm, backoffMs: 100, wait: async (ms) => waits.push(ms) });
    assert.deepEqual(waits, [100, 200]);
    assert.equal(res.embedded, 1);
    assert.deepEqual(res.errors, []);
});

test('embedItems: a failing batch yields nulls, others still embed', async () => {
    const llm = fakeLLM((texts, n) => { if (n === 1) throw llmError('bad_request'); return texts.map(() => [2]); });
    const res = await embedItems([{ title: 'a' }, { title: 'b' }], { llm, batchSize: 1, wait: async () => {} });
    assert.deepEqual(res.vectors, [null, [1]]);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /bad_request/);
});

test('embedItems: count mismatch is treated as failure, not misaligned', async () => {
    const llm = fakeLLM(() => [[1]]);
    const res = await embedItems([{ title: 'a' }, { title: 'b' }], { llm, wait: async () => {} });
    assert.deepEqual(res.vectors, [null, null]);
    assert.match(res.errors[0], /expected 2 embeddings, got 1/);
});

test('vectorIndexDefinition: cosine vector + filter fields', () => {
    const def = vectorIndexDefinition(768);
    assert.deepEqual(def.fields[0], { type: 'vector', path: 'embedding', numDimensions: 768, similarity: 'cosine' });
    assert.deepEqual(def.fields.slice(1).map((f) => f.path), ['lang', 'publishedAt', 'category', 'sourceId', 'storyId']);
});

test('embedItems: paces batches to requestsPerMinute and defers over maxItems', async () => {
    const waits = [];
    const llm = fakeLLM((texts) => texts.map(() => [1]));
    const items = Array.from({ length: 7 }, (_, i) => ({ title: `t${i}` }));
    const res = await embedItems(items, { llm, requestsPerMinute: 2, maxItems: 5, wait: async (ms) => waits.push(ms) });
    assert.deepEqual(llm.calls.map((c) => c.texts.length), [2, 2, 1]);
    assert.deepEqual(waits, [60000, 60000]); // no wait before the first batch
    assert.equal(res.embedded, 5);
    assert.equal(res.deferred, 2);
    assert.deepEqual(res.vectors.slice(5), [null, null]);
});

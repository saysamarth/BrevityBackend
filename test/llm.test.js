const test = require('node:test');
const assert = require('node:assert/strict');

const { createGeminiProvider } = require('../src/providers/llm/gemini');
const { createLLM, LLMError } = require('../src/providers/llm');

/** Minimal axios stand-in that records calls and returns/throws what we tell it. */
function fakeHttp(handler) {
    const calls = [];
    return {
        calls,
        async post(url, body, opts) {
            calls.push({ url, body, opts });
            return handler(url, body, opts);
        },
    };
}

const httpError = (status, message = 'boom') =>
    Object.assign(new Error(message), { response: { status, data: { error: { message } } } });

test('generate: sends prompt, key header and returns text + model', async () => {
    const http = fakeHttp(() => ({
        data: { modelVersion: 'gemini-x', candidates: [{ content: { parts: [{ text: 'hello' }] } }] },
    }));
    const llm = createGeminiProvider({ apiKey: 'k', model: 'm1', http });

    const out = await llm.generate({ prompt: 'hi', system: 'be brief' });

    assert.deepEqual(out, { text: 'hello', model: 'gemini-x' });
    assert.match(http.calls[0].url, /\/m1:generateContent$/);
    assert.equal(http.calls[0].opts.headers['x-goog-api-key'], 'k');
    assert.equal(http.calls[0].body.contents[0].parts[0].text, 'hi');
    assert.equal(http.calls[0].body.systemInstruction.parts[0].text, 'be brief');
});

test('generate: maps multi-turn roles (assistant -> model)', async () => {
    const http = fakeHttp(() => ({ data: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } }));
    const llm = createGeminiProvider({ apiKey: 'k', http });

    await llm.generate({
        messages: [
            { role: 'user', content: 'q1' },
            { role: 'assistant', content: 'a1' },
            { role: 'user', content: 'q2' },
        ],
    });

    assert.deepEqual(http.calls[0].body.contents.map((c) => c.role), ['user', 'model', 'user']);
});

test('generate: maps provider errors to LLMError codes/statuses', async () => {
    const cases = [
        [429, 'rate_limited', 429],
        [503, 'unavailable', 503],
        [400, 'bad_request', 400],
        [403, 'auth', 502],
    ];
    for (const [status, code, outStatus] of cases) {
        const llm = createGeminiProvider({ apiKey: 'k', http: fakeHttp(() => { throw httpError(status); }) });
        await assert.rejects(llm.generate({ prompt: 'x' }), (e) => {
            assert.ok(e instanceof LLMError);
            assert.equal(e.code, code);
            assert.equal(e.status, outStatus);
            return true;
        });
    }
});

test('generate: timeout and empty responses', async () => {
    const timeout = createGeminiProvider({
        apiKey: 'k',
        http: fakeHttp(() => { throw Object.assign(new Error('t'), { code: 'ECONNABORTED' }); }),
    });
    await assert.rejects(timeout.generate({ prompt: 'x' }), { code: 'timeout', status: 408 });

    const empty = createGeminiProvider({ apiKey: 'k', http: fakeHttp(() => ({ data: { candidates: [] } })) });
    await assert.rejects(empty.generate({ prompt: 'x' }), { code: 'empty' });

    await assert.rejects(empty.generate({ prompt: '   ' }), { code: 'bad_request' });
});

test('embed: batches texts with dims + task type, returns vectors', async () => {
    const http = fakeHttp((url, body) => ({
        data: { embeddings: body.requests.map(() => ({ values: [0.1, 0.2] })) },
    }));
    const llm = createGeminiProvider({ apiKey: 'k', embeddingModel: 'emb', embeddingDims: 256, http });

    const out = await llm.embed(['a', 'b'], { taskType: 'RETRIEVAL_QUERY' });

    assert.deepEqual(out, [[0.1, 0.2], [0.1, 0.2]]);
    assert.match(http.calls[0].url, /\/emb:batchEmbedContents$/);
    assert.equal(http.calls[0].body.requests[0].outputDimensionality, 256);
    assert.equal(http.calls[0].body.requests[0].taskType, 'RETRIEVAL_QUERY');
    assert.deepEqual(await llm.embed([]), []);
    await assert.rejects(llm.embed(new Array(101).fill('x')), { code: 'bad_request' });
});

test('createLLM: picks provider from env and validates config', () => {
    const llm = createLLM({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm2', EMBEDDING_DIMS: '512' });
    assert.equal(llm.name, 'gemini');
    assert.equal(llm.model, 'm2');
    assert.equal(llm.embeddingDims, 512);

    assert.throws(() => createLLM({ LLM_PROVIDER: 'nope', GEMINI_API_KEY: 'k' }), /Unknown LLM_PROVIDER/);
    assert.throws(() => createLLM({}), /GEMINI_API_KEY is not set/);
});

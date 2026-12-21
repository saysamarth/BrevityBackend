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

    assert.deepEqual(out, { text: 'hello', model: 'gemini-x', truncated: false });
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

test('generate: per-call model override, no thinking config by default, truncation flag', async () => {
    const http = fakeHttp(() => ({
        data: { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'plan', thought: true }, { text: 'answer' }] } }] },
    }));
    const llm = createGeminiProvider({ apiKey: 'k', model: 'default-m', http });

    const out = await llm.generate({ prompt: 'x', model: 'lite-m' });

    assert.match(http.calls[0].url, /\/lite-m:generateContent$/);
    assert.equal(http.calls[0].body.generationConfig.thinkingConfig, undefined);
    assert.equal(http.calls[0].body.generationConfig.maxOutputTokens, 4096);
    assert.equal(out.text, 'answer', 'thought parts are not part of the answer');
    assert.equal(out.truncated, true);
});

test('generate: schema requests JSON and parses it; bad JSON is an LLMError', async () => {
    const schema = { type: 'OBJECT', properties: { a: { type: 'INTEGER' } } };
    const ok = fakeHttp(() => ({ data: { candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] } }));
    const out = await createGeminiProvider({ apiKey: 'k', http: ok }).generate({ prompt: 'x', schema });
    assert.deepEqual(out.json, { a: 1 });
    assert.equal(ok.calls[0].body.generationConfig.responseMimeType, 'application/json');
    assert.deepEqual(ok.calls[0].body.generationConfig.responseSchema, schema);

    const bad = fakeHttp(() => ({ data: { candidates: [{ content: { parts: [{ text: '{"a":' }] } }] } }));
    await assert.rejects(createGeminiProvider({ apiKey: 'k', http: bad }).generate({ prompt: 'x', schema }), { name: 'LLMError', code: 'empty' });
});


test('generate: a model that rejects the thinking budget is retried once without it', async () => {
    const http = fakeHttp((url, body) => {
        if (body.generationConfig.thinkingConfig) throw httpError(400, 'Request contains an invalid argument.');
        return { data: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } };
    });
    const out = await createGeminiProvider({ apiKey: 'k', http, thinkingBudget: 0 }).generate({ prompt: 'x' });
    assert.equal(out.text, 'ok');
    assert.equal(http.calls.length, 2);

    const always400 = fakeHttp(() => { throw httpError(400); });
    await assert.rejects(createGeminiProvider({ apiKey: 'k', http: always400 }).generate({ prompt: 'x' }), { code: 'bad_request' });
    assert.equal(always400.calls.length, 1, 'no retry when no thinking budget was sent');
});

const axios = require('axios');
const { LLMError } = require('./errors');

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

const SAFETY_SETTINGS = [
    'HARM_CATEGORY_HARASSMENT',
    'HARM_CATEGORY_HATE_SPEECH',
    'HARM_CATEGORY_SEXUALLY_EXPLICIT',
    'HARM_CATEGORY_DANGEROUS_CONTENT',
].map((category) => ({ category, threshold: 'BLOCK_MEDIUM_AND_ABOVE' }));

/** Map an axios error from the Gemini API onto an LLMError. */
function toLLMError(error) {
    if (error instanceof LLMError) return error;
    const provider = 'gemini';
    if (error.code === 'ECONNABORTED' || error.name === 'CanceledError') {
        return new LLMError('LLM request timed out', { code: 'timeout', status: 408, provider, cause: error });
    }
    const status = error.response?.status;
    const message = error.response?.data?.error?.message || error.message;
    switch (status) {
        case 400:
            return new LLMError(message, { code: 'bad_request', status: 400, provider, cause: error });
        case 401:
        case 403:
            // Our key/config is wrong; don't blame the client.
            return new LLMError('LLM provider rejected our credentials', { code: 'auth', status: 502, provider, cause: error });
        case 429:
            return new LLMError('LLM rate limit exceeded', { code: 'rate_limited', status: 429, provider, cause: error });
        case 500:
        case 503:
            return new LLMError('LLM provider is temporarily unavailable', { code: 'unavailable', status: 503, provider, cause: error });
        default:
            return new LLMError(message || 'LLM request failed', { code: 'unknown', status: 500, provider, cause: error });
    }
}

/** Build a generateContent request body. Throws LLMError(bad_request) on empty input. */
function buildGeneratePayload({ prompt, messages, system, schema, thinkingBudget, maxTokens, temperature }) {
    const turns = messages?.length ? messages : [{ role: 'user', content: prompt }];
    if (!turns.every((m) => typeof m.content === 'string' && m.content.trim())) {
        throw new LLMError('prompt or messages is required', { code: 'bad_request', status: 400, provider: 'gemini' });
    }
    const generationConfig = { maxOutputTokens: maxTokens, temperature, topK: 40, topP: 0.95 };
    if (Number.isFinite(thinkingBudget)) generationConfig.thinkingConfig = { thinkingBudget };
    if (schema) {
        generationConfig.responseMimeType = 'application/json';
        generationConfig.responseSchema = schema;
    }
    const payload = {
        contents: turns.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
        })),
        generationConfig,
        safetySettings: SAFETY_SETTINGS,
    };
    if (system) payload.systemInstruction = { parts: [{ text: system }] };
    return payload;
}

/** With responseType 'stream', an HTTP error's body is a stream: read it so the error message survives. */
async function withStreamedErrorBody(error) {
    const body = error.response?.data;
    if (body && typeof body.on === 'function') {
        let text = '';
        try {
            for await (const c of body) text += c.toString('utf8');
            error.response.data = JSON.parse(text);
        } catch {
            error.response.data = { error: { message: text.slice(0, 300) } };
        }
    }
    return error;
}

/**
 * Gemini implementation of the LLMProvider interface.
 *
 * @param {object} config
 * @param {string} config.apiKey
 * @param {string} [config.model]           text model, e.g. gemini-flash-lite-latest
 * @param {string} [config.embeddingModel]  e.g. gemini-embedding-001
 * @param {number} [config.embeddingDims]   output dimensionality for embeddings
 * @param {number} [config.thinkingBudget]  default reasoning budget for generate(); unset = model default
 * @param {object} [config.http]            axios-compatible client (injectable for tests)
 */
function createGeminiProvider({
    apiKey,
    model = 'gemini-flash-latest',
    embeddingModel = 'gemini-embedding-001',
    embeddingDims = 768,
    thinkingBudget: defaultThinkingBudget,
    http = axios,
} = {}) {
    if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
    const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };

    return {
        name: 'gemini',
        model,
        embeddingModel,
        embeddingDims,

        /**
         * Generate text.
         * @param {object} req
         * @param {string} [req.prompt]       single-turn prompt
         * @param {{role:'user'|'assistant', content:string}[]} [req.messages] multi-turn history
         * @param {string} [req.system]       system instruction
         * @param {string} [req.model]        override the provider's default text model for this call
         * @param {object} [req.schema]       JSON schema (OpenAPI subset): the reply is JSON, parsed into `json`
         * @param {number} [req.thinkingBudget] reasoning tokens. Unset = the model's default. Support
         *                                     differs by model (flash-lite rejects 0), so a 400 with a
         *                                     budget set is retried once without it.
         * @param {number} [req.maxTokens=4096] thinking tokens count against this on Gemini 2.5+/3.x,
         *                                     so it is generous to leave room for the answer.
         * @param {number} [req.temperature=0.7]
         * @param {number} [req.timeoutMs=30000]
         * @returns {Promise<{text:string, model:string, truncated:boolean, json?:any}>}
         */
        async generate({
            prompt, messages, system, model: callModel, schema,
            thinkingBudget = defaultThinkingBudget, maxTokens = 4096, temperature = 0.7, timeoutMs = 30000,
        } = {}) {
            const useModel = callModel || model;
            const payload = buildGeneratePayload({ prompt, messages, system, schema, thinkingBudget, maxTokens, temperature });
            const post = (body) => http.post(`${BASE_URL}/${useModel}:generateContent`, body, { headers, timeout: timeoutMs });

            try {
                let data;
                try {
                    ({ data } = await post(payload));
                } catch (error) {
                    if (error.response?.status !== 400 || !payload.generationConfig.thinkingConfig) throw error;
                    delete payload.generationConfig.thinkingConfig;
                    ({ data } = await post(payload));
                }
                const candidate = data?.candidates?.[0];
                const text = candidate?.content?.parts?.filter((p) => !p.thought).map((p) => p.text || '').join('');
                if (!text) {
                    throw new LLMError('Empty response from LLM', { code: 'empty', status: 502, provider: 'gemini' });
                }
                const out = { text, model: data.modelVersion || useModel, truncated: candidate.finishReason === 'MAX_TOKENS' };
                if (schema) {
                    try {
                        out.json = JSON.parse(text);
                    } catch (cause) {
                        throw new LLMError('LLM returned invalid JSON', { code: 'empty', status: 502, provider: 'gemini', cause });
                    }
                }
                return out;
            } catch (error) {
                throw toLLMError(error);
            }
        },

        /**
         * Stream generated text as it is produced (Gemini streamGenerateContent, SSE).
         * Same request options as generate(). Yields text chunks; the returned
         * iterator's final value is { model, truncated }.
         * @returns {AsyncGenerator<string, {model:string, truncated:boolean}>}
         */
        async *stream({
            prompt, messages, system, model: callModel,
            thinkingBudget = defaultThinkingBudget, maxTokens = 4096, temperature = 0.7, timeoutMs = 60000, signal,
        } = {}) {
            const useModel = callModel || model;
            const payload = buildGeneratePayload({ prompt, messages, system, thinkingBudget, maxTokens, temperature });
            const post = (body) => http.post(`${BASE_URL}/${useModel}:streamGenerateContent?alt=sse`, body, {
                headers, timeout: timeoutMs, responseType: 'stream', signal,
            });
            let res;
            try {
                try {
                    res = await post(payload);
                } catch (error) {
                    if (error.response?.status !== 400 || !payload.generationConfig.thinkingConfig) throw error;
                    delete payload.generationConfig.thinkingConfig;
                    res = await post(payload);
                }
            } catch (error) {
                throw toLLMError(await withStreamedErrorBody(error));
            }

            let buffer = '';
            let modelVersion = useModel;
            let truncated = false;
            let any = false;
            try {
                for await (const chunk of res.data) {
                    buffer += chunk.toString('utf8');
                    let nl;
                    while ((nl = buffer.indexOf('\n')) >= 0) {
                        const line = buffer.slice(0, nl).trim();
                        buffer = buffer.slice(nl + 1);
                        if (!line.startsWith('data:')) continue;
                        let data;
                        try {
                            data = JSON.parse(line.slice(5).trim());
                        } catch {
                            continue;
                        }
                        if (data.modelVersion) modelVersion = data.modelVersion;
                        const cand = data.candidates?.[0];
                        if (cand?.finishReason === 'MAX_TOKENS') truncated = true;
                        const text = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
                        if (text) {
                            any = true;
                            yield text;
                        }
                    }
                }
            } catch (error) {
                throw toLLMError(error);
            }
            if (!any) throw new LLMError('Empty response from LLM', { code: 'empty', status: 502, provider: 'gemini' });
            return { model: modelVersion, truncated };
        },

        /**
         * Embed texts in one batch call (Gemini allows up to 100 per request).
         * @param {string[]} texts
         * @param {object} [opts]
         * @param {'RETRIEVAL_DOCUMENT'|'RETRIEVAL_QUERY'|'SEMANTIC_SIMILARITY'|'CLASSIFICATION'|'CLUSTERING'} [opts.taskType]
         * @returns {Promise<number[][]>}
         */
        async embed(texts, { taskType = 'RETRIEVAL_DOCUMENT', timeoutMs = 30000 } = {}) {
            if (!Array.isArray(texts) || texts.length === 0) return [];
            if (texts.length > 100) {
                throw new LLMError('embed() accepts at most 100 texts per call', { code: 'bad_request', status: 400, provider: 'gemini' });
            }
            const payload = {
                requests: texts.map((text) => ({
                    model: `models/${embeddingModel}`,
                    content: { parts: [{ text }] },
                    taskType,
                    outputDimensionality: embeddingDims,
                })),
            };
            try {
                const { data } = await http.post(`${BASE_URL}/${embeddingModel}:batchEmbedContents`, payload, {
                    headers,
                    timeout: timeoutMs,
                });
                return (data.embeddings || []).map((e) => e.values);
            } catch (error) {
                throw toLLMError(error);
            }
        },
    };
}

module.exports = { createGeminiProvider, toLLMError, buildGeneratePayload };

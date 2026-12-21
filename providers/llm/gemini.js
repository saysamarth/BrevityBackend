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

/**
 * Gemini implementation of the LLMProvider interface.
 *
 * @param {object} config
 * @param {string} config.apiKey
 * @param {string} [config.model]           text model, e.g. gemini-flash-lite-latest
 * @param {string} [config.embeddingModel]  e.g. gemini-embedding-001
 * @param {number} [config.embeddingDims]   output dimensionality for embeddings
 * @param {object} [config.http]            axios-compatible client (injectable for tests)
 */
function createGeminiProvider({
    apiKey,
    model = 'gemini-flash-latest',
    embeddingModel = 'gemini-embedding-001',
    embeddingDims = 768,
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
         * @param {number} [req.maxTokens=1024]
         * @param {number} [req.temperature=0.7]
         * @param {number} [req.timeoutMs=30000]
         * @returns {Promise<{text:string, model:string}>}
         */
        async generate({ prompt, messages, system, maxTokens = 1024, temperature = 0.7, timeoutMs = 30000 } = {}) {
            const turns = messages?.length ? messages : [{ role: 'user', content: prompt }];
            if (!turns.every((m) => typeof m.content === 'string' && m.content.trim())) {
                throw new LLMError('prompt or messages is required', { code: 'bad_request', status: 400, provider: 'gemini' });
            }

            const payload = {
                contents: turns.map((m) => ({
                    role: m.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: m.content }],
                })),
                generationConfig: { maxOutputTokens: maxTokens, temperature, topK: 40, topP: 0.95 },
                safetySettings: SAFETY_SETTINGS,
            };
            if (system) payload.systemInstruction = { parts: [{ text: system }] };

            try {
                const { data } = await http.post(`${BASE_URL}/${model}:generateContent`, payload, {
                    headers,
                    timeout: timeoutMs,
                });
                const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('');
                if (!text) {
                    throw new LLMError('Empty response from LLM', { code: 'empty', status: 502, provider: 'gemini' });
                }
                return { text, model: data.modelVersion || model };
            } catch (error) {
                throw toLLMError(error);
            }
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

module.exports = { createGeminiProvider, toLLMError };

/**
 * LLM provider factory.
 *
 * Every provider implements the same interface:
 *   generate({ prompt | messages, system, model, schema, thinkingBudget, maxTokens, temperature })
 *     -> { text, model, truncated, json? }
 *   stream({ same options }) -> async iterator of text chunks
 *   embed(texts[], { taskType }) -> number[][]
 *
 * Pick one with LLM_PROVIDER (default "gemini"). To add Claude/OpenAI later,
 * add a file next to gemini.js and register it in FACTORIES below.
 */
const { createGeminiProvider } = require('./gemini');
const { LLMError } = require('./errors');

const FACTORIES = {
    gemini: (env) =>
        createGeminiProvider({
            apiKey: env.GEMINI_API_KEY,
            model: env.GEMINI_MODEL || 'gemini-flash-latest',
            embeddingModel: env.EMBEDDING_MODEL || 'gemini-embedding-001',
            embeddingDims: Number(env.EMBEDDING_DIMS) || 768,
            thinkingBudget: env.GEMINI_THINKING_BUDGET ? Number(env.GEMINI_THINKING_BUDGET) : undefined,
        }),
};

let cached = null;

/** Build a provider from an env-like object (no caching; handy for tests and jobs). */
function createLLM(env = process.env) {
    const name = (env.LLM_PROVIDER || 'gemini').toLowerCase();
    const factory = FACTORIES[name];
    if (!factory) {
        throw new Error(`Unknown LLM_PROVIDER "${name}". Available: ${Object.keys(FACTORIES).join(', ')}`);
    }
    return factory(env);
}

/** Shared provider for the running server, created on first use. */
function getLLM() {
    if (!cached) cached = createLLM(process.env);
    return cached;
}

module.exports = { getLLM, createLLM, LLMError, availableProviders: Object.keys(FACTORIES) };

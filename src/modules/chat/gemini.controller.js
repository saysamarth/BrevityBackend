const { getLLM, LLMError } = require('../../providers/llm');

// Rate limiting store (in production, consider using Redis)
const rateLimitStore = new Map();

// Simple rate limiter middleware
const rateLimit = (maxRequests = 60, timeWindowMs = 60000) => {
    return (req, res, next) => {
        const clientId = req.user?.id || req.ip || 'default';
        const now = Date.now();

        if (!rateLimitStore.has(clientId)) {
            rateLimitStore.set(clientId, []);
        }

        const requests = rateLimitStore.get(clientId);

        // Remove old requests outside the time window
        const validRequests = requests.filter(time => now - time < timeWindowMs);

        if (validRequests.length >= maxRequests) {
            return res.status(429).json({
                success: false,
                error: 'Rate limit exceeded',
                message: `Maximum ${maxRequests} requests per ${timeWindowMs / 1000} seconds`
            });
        }

        validRequests.push(now);
        rateLimitStore.set(clientId, validRequests);

        next();
    };
};

// Generate content via the configured LLM provider (LLM_PROVIDER, default gemini)
const generateContent = async (req, res) => {
    const { input, prompt } = req.body;
    const userId = req.user?.id;

    if (!input && !prompt) {
        return res.status(400).json({
            success: false,
            error: 'Input or prompt is required'
        });
    }

    // Compress and clean the prompt
    const compressedPrompt = (input || prompt).replace(/\s+/g, ' ').trim();

    try {
        const { text, model } = await getLLM().generate({ prompt: compressedPrompt });
        res.json({
            success: true,
            data: { text, model, userId },
            timestamp: new Date().toISOString()
        });
    } catch (error) {
        const err = error instanceof LLMError ? error : new LLMError(error.message);
        console.error(`LLM error [${err.provider || 'unknown'}/${err.code}]:`, err.message);
        const labels = {
            rate_limited: 'Rate limit exceeded',
            bad_request: 'Invalid request',
            timeout: 'Request timeout',
            unavailable: 'Assistant temporarily unavailable',
        };
        res.status(err.status || 500).json({
            success: false,
            error: labels[err.code] || 'Assistant error',
            // Client errors can say why; server-side failures stay generic.
            message: err.status && err.status < 500 ? err.message : 'Failed to process request'
        });
    }
};

// Health check for the LLM service (reports provider + model, never the key)
const getGeminiHealth = async (req, res) => {
    let data;
    try {
        const llm = getLLM();
        data = { provider: llm.name, model: llm.model, embeddingModel: llm.embeddingModel, hasApiKey: true };
    } catch (error) {
        data = { provider: process.env.LLM_PROVIDER || 'gemini', hasApiKey: false, error: error.message };
    }
    res.json({
        success: true,
        status: data.hasApiKey ? 'OK' : 'MISCONFIGURED',
        message: 'LLM service is running',
        data,
        timestamp: new Date().toISOString()
    });
};

module.exports = {
    generateContent,
    getGeminiHealth,
    rateLimit
};

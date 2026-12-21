/**
 * Provider-neutral error for LLM calls.
 *
 * Every provider maps its own failures onto these codes so callers
 * (controllers, ingestion jobs) never depend on a vendor's error format.
 */
class LLMError extends Error {
    /**
     * @param {string} message
     * @param {object} opts
     * @param {'rate_limited'|'quota_exceeded'|'bad_request'|'auth'|'unavailable'|'timeout'|'empty'|'unknown'} opts.code
     * @param {number} [opts.status] HTTP status to surface to API clients
     * @param {string} [opts.provider]
     * @param {Error}  [opts.cause]
     */
    constructor(message, { code = 'unknown', status = 500, provider, cause } = {}) {
        super(message);
        this.name = 'LLMError';
        this.code = code;
        this.status = status;
        this.provider = provider;
        if (cause) this.cause = cause;
    }
}

module.exports = { LLMError };

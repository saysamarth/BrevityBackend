/**
 * Google Fact Check Tools API (claims:search): searches ClaimReviews published by
 * fact-checkers worldwide, including Indian IFCN signatories. Free with an API
 * key from a Google Cloud project (FACTCHECK_API_KEY); without one the provider
 * is disabled and returns nothing.
 *
 * FactCheckProvider interface: { name, enabled, search(query, { languageCode, maxAgeDays }) }
 *   -> [{ url, publisher, claim, rating, lang, publishedAt, title }]
 */
const axios = require('axios');

const URL = 'https://factchecktools.googleapis.com/v1alpha1/claims:search';

function createGoogleFactCheck({ apiKey, http = axios, timeoutMs = 10000 } = {}) {
    return {
        name: 'google',
        enabled: Boolean(apiKey),

        async search(query, { languageCode, maxAgeDays = 365, pageSize = 5 } = {}) {
            if (!apiKey || !query) return [];
            const params = { query: String(query).slice(0, 300), pageSize, maxAgeDays };
            if (languageCode) params.languageCode = languageCode;
            const { data } = await http.get(URL, {
                params,
                // The key goes in a header, not the query string, so it never lands in URLs or logs.
                headers: { 'X-goog-api-key': apiKey },
                timeout: timeoutMs,
            });
            const out = [];
            for (const claim of data?.claims || []) {
                for (const review of claim.claimReview || []) {
                    if (!review?.url || !claim.text) continue;
                    out.push({
                        url: review.url,
                        publisher: review.publisher?.name || review.publisher?.site || 'Fact-checker',
                        claim: String(claim.text).replace(/\s+/g, ' ').trim().slice(0, 400),
                        rating: String(review.textualRating || '').slice(0, 120),
                        lang: review.languageCode || languageCode || undefined,
                        publishedAt: review.reviewDate ? new Date(review.reviewDate) : undefined,
                        title: review.title || claim.text,
                    });
                }
            }
            return out;
        },
    };
}

let cached = null;
function getFactCheckProvider(env = process.env) {
    if (!cached) cached = createGoogleFactCheck({ apiKey: env.FACTCHECK_API_KEY });
    return cached;
}

module.exports = { createGoogleFactCheck, getFactCheckProvider };

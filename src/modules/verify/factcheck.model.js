const mongoose = require('mongoose');

/**
 * A published fact-check by a professional fact-checker (BOOM, Factly, Alt
 * News…), read from their feeds by src/modules/verify/factchecks.js. The
 * credibility score matches story claims against these.
 */
const factCheckSchema = new mongoose.Schema(
    {
        url: { type: String, required: true, trim: true },
        sourceId: { type: String, trim: true }, // config/factcheckers.json id
        publisher: { type: String, trim: true },
        lang: { type: String, trim: true },
        title: { type: String, trim: true },
        description: { type: String, trim: true, default: '' },
        publishedAt: { type: Date },
        fetchedAt: { type: Date },
        // pending: not read yet; ready: claim + verdict known; skipped: not a fact-check
        // (explainer, news); failed: gave up after MAX_ATTEMPTS.
        status: { type: String, enum: ['pending', 'ready', 'skipped', 'failed'], default: 'pending' },
        attempts: { type: Number, default: 0 },
        claim: { type: String, trim: true }, // the claim that was checked
        verdict: { type: String, enum: ['false', 'misleading', 'true', 'unproven'] },
        rating: { type: String, trim: true }, // publisher's own words, e.g. "Partly False"
        method: { type: String, enum: ['claimreview', 'llm', 'api'] },
        // Unit vector of claim + headline (RETRIEVAL_DOCUMENT, like articles). Unset until embedded.
        embedding: { type: [Number], select: false, default: undefined },
        embeddedAt: { type: Date },
        // Set once this fact-check has been searched against recent articles (factcheckMatch.js).
        matchedAt: { type: Date },
        expiresAt: { type: Date },
    },
    { versionKey: false, collection: 'factchecks' },
);

factCheckSchema.index({ url: 1 }, { unique: true });
factCheckSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
factCheckSchema.index({ status: 1, publishedAt: -1 });

module.exports = mongoose.models.FactCheck || mongoose.model('FactCheck', factCheckSchema);

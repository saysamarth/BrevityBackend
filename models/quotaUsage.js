const mongoose = require('mongoose');

/** Daily usage counters for external quotas, e.g. _id "embed:2026-12-21". */
const quotaUsageSchema = new mongoose.Schema(
    {
        _id: { type: String },
        count: { type: Number, default: 0 },
        // Keep a few weeks of history for debugging, then let Mongo clean up.
        expiresAt: { type: Date, index: { expireAfterSeconds: 0 } },
    },
    { versionKey: false, collection: 'quota_usage' },
);

module.exports = mongoose.model('QuotaUsage', quotaUsageSchema);

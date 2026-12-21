const mongoose = require('mongoose');
const { EVENT_TYPES } = require('./weights');

/** Raw interaction log (kept 90 days) — the profile is derived from it incrementally. */
const eventSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        articleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article', required: true },
        type: { type: String, enum: EVENT_TYPES, required: true },
        dwellMs: { type: Number },
        weight: { type: Number },
        at: { type: Date, required: true },
        expiresAt: { type: Date },
    },
    { versionKey: false, collection: 'events' },
);
eventSchema.index({ userId: 1, at: -1 });
// Story-update alerts look up who engaged with a story's articles.
eventSchema.index({ articleId: 1, at: -1 });
eventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.Event || mongoose.model('Event', eventSchema);

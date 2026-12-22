const mongoose = require('mongoose');

/**
 * Log of every push sent: used for daily caps, "send once" de-duplication,
 * and open-rate tracking. Kept 30 days.
 */
const notificationSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        type: { type: String, required: true }, // breaking | digest | story_update | correction | test
        key: { type: String }, // de-dup key, e.g. story id
        articleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article' },
        storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story' },
        title: { type: String },
        sentAt: { type: Date, required: true },
        devices: { type: Number, default: 0 },
        openedAt: { type: Date },
        expiresAt: { type: Date },
    },
    { versionKey: false, collection: 'notifications' },
);
notificationSchema.index({ userId: 1, sentAt: -1 });
notificationSchema.index({ userId: 1, type: 1, key: 1 });
notificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.Notification || mongoose.model('Notification', notificationSchema);

const mongoose = require('mongoose');

/** A phone that can receive push notifications (one FCM registration token). */
const deviceSchema = new mongoose.Schema(
    {
        token: { type: String, required: true, unique: true },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
        platform: { type: String, enum: ['android', 'ios', 'web'], default: 'android' },
        lang: { type: String, trim: true }, // app UI language
        appVersion: { type: String, trim: true },
        createdAt: { type: Date },
        lastSeenAt: { type: Date },
    },
    { versionKey: false, collection: 'devices' },
);

module.exports = mongoose.models.Device || mongoose.model('Device', deviceSchema);

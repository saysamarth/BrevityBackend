const mongoose = require('mongoose');
const { DEFAULT_SETTINGS } = require('./settings');

/** Per-user notification settings. Missing doc = defaults. */
const settingsSchema = new mongoose.Schema(
    {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // = userId
        breaking: { type: Boolean, default: DEFAULT_SETTINGS.breaking },
        digest: { type: Boolean, default: DEFAULT_SETTINGS.digest },
        storyUpdates: { type: Boolean, default: DEFAULT_SETTINGS.storyUpdates },
        digestHour: { type: Number, default: DEFAULT_SETTINGS.digestHour }, // local hour 0-23
        quietStart: { type: Number, default: DEFAULT_SETTINGS.quietStart }, // local hour; quiet from here…
        quietEnd: { type: Number, default: DEFAULT_SETTINGS.quietEnd }, // …until here
        maxPerDay: { type: Number, default: DEFAULT_SETTINGS.maxPerDay },
        utcOffsetMin: { type: Number, default: DEFAULT_SETTINGS.utcOffsetMin }, // from the phone; IST = 330
        updatedAt: { type: Date },
    },
    { versionKey: false, collection: 'notify_settings' },
);

module.exports = mongoose.models.NotifySettings || mongoose.model('NotifySettings', settingsSchema);

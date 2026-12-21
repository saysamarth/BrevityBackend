const mongoose = require('mongoose');

const kv = [{ _id: false, k: String, v: Number }];

/**
 * Per-user interest profile, updated incrementally from events (no batch training).
 *   posVec / negVec   unit-length EMA of embeddings of liked / disliked articles
 *   *Aff              decayed affinity scores, kept as [{k, v}] (keys may contain dots)
 *   prefs             what the user chose in onboarding/settings
 */
const profileSchema = new mongoose.Schema(
    {
        _id: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // = userId
        posVec: { type: [Number], default: undefined },
        negVec: { type: [Number], default: undefined },
        posCount: { type: Number, default: 0 },
        negCount: { type: Number, default: 0 },
        categoryAff: { type: kv, default: [] },
        sourceAff: { type: kv, default: [] },
        entityAff: { type: kv, default: [] },
        hiddenSources: { type: [String], default: [] },
        mutedCategories: { type: [String], default: [] },
        // Most recent first; used to avoid re-showing what the user already saw.
        seen: { type: [{ _id: false, id: mongoose.Schema.Types.ObjectId, at: Date }], default: [] },
        prefs: {
            langs: { type: [String], default: undefined },
            state: { type: String },
            topics: { type: [String], default: undefined },
            onboardedAt: { type: Date },
        },
        // Last generated For You ranking, so page 2+ is stable.
        lastFeed: {
            ids: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
            reasons: { type: [String], default: undefined },
            at: { type: Date },
        },
        updatedAt: { type: Date },
    },
    { versionKey: false, collection: 'user_profiles' },
);

module.exports = mongoose.models.UserProfile || mongoose.model('UserProfile', profileSchema);

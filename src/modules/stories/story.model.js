const mongoose = require('mongoose');

/**
 * A story = articles from different outlets about the same event, grouped by
 * src/modules/stories/clusterer.js. Fields are recomputed from member articles
 * every time an article joins, so they never drift.
 */
const storySchema = new mongoose.Schema(
    {
        title: { type: String, trim: true }, // lead article's title
        leadArticleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article' },
        category: { type: String, trim: true },
        state: { type: String, trim: true },
        articleCount: { type: Number, default: 0 },
        sourceCount: { type: Number, default: 0 }, // distinct publishers (by sourceName)
        sourceIds: { type: [String], default: undefined },
        // Independent voices: sister outlets (one owner) and wire copies (PTI, ANI…)
        // collapse into one (src/modules/verify/independence.js).
        independentSources: { type: Number },
        voices: { type: [String], default: undefined }, // e.g. ["ht-media", "wire:pti"]
        langs: { type: [String], default: undefined },
        firstSeen: { type: Date }, // earliest member publishedAt
        lastSeen: { type: Date }, // latest member publishedAt
        // Distinct publishers per hour over the last VELOCITY_WINDOW_H at recompute time.
        velocity: { type: Number, default: 0 },
        // Layer-1 claim check (src/modules/verify/claims.js): the story's core claims and
        // which member articles support or contradict each. hash = member set it was run on.
        claimCheck: {
            type: new mongoose.Schema({
                hash: String,
                checkedAt: Date,
                kind: { type: String, enum: ['report', 'opinion', 'analysis', 'other'] },
                stakes: { type: String, enum: ['high', 'normal'] },
                claims: [{
                    _id: false,
                    text: String,
                    supports: { type: [String], default: undefined }, // article ids
                    contradicts: { type: [String], default: undefined },
                    note: String,
                    // contradiction explained by a later report updating the facts
                    updated: Boolean,
                }],
            }, { _id: false }),
            default: undefined,
        },
        // Fact-checks judged against this story (src/modules/verify/factcheckMatch.js).
        // Only relation "same" (the story repeats the checked claim) affects the score.
        factChecks: {
            type: [{
                _id: false,
                factCheckId: { type: mongoose.Schema.Types.ObjectId, ref: 'FactCheck' },
                url: String,
                publisher: String,
                verdict: { type: String, enum: ['false', 'misleading', 'true', 'unproven'] },
                rating: String,
                claim: String,
                relation: { type: String, enum: ['same', 'debunks', 'related', 'unrelated'] },
                cos: Number,
                judgedAt: Date,
            }],
            default: undefined,
        },
        factMatch: { type: new mongoose.Schema({ at: Date }, { _id: false }), default: undefined },
        // A BlyFt reviewer's verdict (src/modules/verify/review.js). Overrides everything in the score.
        review: {
            type: new mongoose.Schema({
                verdict: { type: String, enum: ['true', 'misleading', 'false', 'unproven'] },
                note: String,
                url: String, // evidence
                by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
                at: Date,
            }, { _id: false }),
            default: undefined,
        },
        // Reader reports summary (src/modules/verify/reports.js); weight feeds the score.
        reports: {
            type: new mongoose.Schema({
                count: Number,
                weight: Number,
                brigading: Boolean,
                lastAt: Date,
            }, { _id: false }),
            default: undefined,
        },
        // Web-search check of a serious single-source claim (src/modules/verify/grounded.js).
        grounded: {
            type: new mongoose.Schema({
                hash: String, // claimCheck.hash it was checked against
                at: Date,
                verdict: { type: String, enum: ['supported', 'contradicted', 'not_found'] },
                note: String,
                sources: { type: [new mongoose.Schema({ url: String, title: String }, { _id: false })], default: undefined },
            }, { _id: false }),
            default: undefined,
        },
        // Credibility score (src/modules/verify/score.js); hash = inputs it was computed from.
        verification: {
            type: new mongoose.Schema({
                score: Number,
                label: { type: String, enum: ['high', 'medium', 'low', 'false', 'opinion'] },
                level: { type: String, enum: ['basic', 'full', 'factcheck', 'human'] },
                reasons: [{ _id: false, code: String, text: String, url: String, params: mongoose.Schema.Types.Mixed }],
                hash: String,
                checkedAt: Date,
                version: Number,
            }, { _id: false }),
            default: undefined,
        },
        updatedAt: { type: Date },
        breakingAt: { type: Date }, // set once when a breaking-news push went out
        expiresAt: { type: Date }, // TTL, pushed forward while the story is active
    },
    { versionKey: false, collection: 'stories' },
);

storySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Trending: active stories by spread.
storySchema.index({ lastSeen: -1, sourceCount: -1 });

module.exports = mongoose.models.Story || mongoose.model('Story', storySchema);

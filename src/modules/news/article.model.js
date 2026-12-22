const { default: mongoose } = require("mongoose");

const articleSchema = new mongoose.Schema({
    title: {
        type: String,
        required: true,
        trim: true,
    },
    description: {
        type: String,
        trim: true,
        default: '',
    },
    url: {
        type: String,
        required: true,
        trim: true,
    },
    urlToImage: {
        type: String,
        trim: true,
        default: null,
    },
    publishedAt: {
        type: Date,
        required: true
    },
    sourceName : {
        type: String,
        required: true,
        trim: true,
    },
    author: {
        type: String,
        trim: true,
    },
    content: {
        type: String,
        default: '',
    },

    // ---- Ingestion pipeline (all optional: user-created articles leave them unset) ----
    origin: { type: String, enum: ['user', 'ingest'], default: 'user' },
    sourceId: { type: String, trim: true },
    lang: { type: String, trim: true },
    region: { type: String, trim: true },
    category: { type: String, trim: true },
    trust: { type: Number, min: 0, max: 1 },
    ingestedAt: { type: Date },
    // Only ingested articles get this. Bookmarking/reacting clears it (see pin()).
    expiresAt: { type: Date },
    // Unit-length vector (EMBEDDING_DIMS). Unset until embedded; default
    // undefined (not []) so { embedding: { $exists: false } } finds pending work.
    embedding: { type: [Number], select: false, default: undefined },
    embeddedAt: { type: Date },
    // Set once the og:image fallback has looked at an image-less article.
    imageCheckedAt: { type: Date },
    // LLM classification (src/modules/ingest/classifier.js). category above is
    // the feed's hint until this runs, then the classifier's answer.
    scope: { type: String, enum: ['local', 'national', 'international'] },
    state: { type: String, trim: true }, // ISO 3166-2:IN, e.g. IN-MH
    city: { type: String, trim: true },
    sentiment: { type: String, enum: ['positive', 'neutral', 'negative'] },
    entities: {
        type: [{ _id: false, name: { type: String, trim: true }, type: { type: String } }],
        default: undefined,
    },
    classifiedAt: { type: Date },
    // Story cluster (src/modules/stories/clusterer.js); set after embedding.
    storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story' },
    // Credibility score copied from the story (src/modules/verify/score.js), or a basic
    // score from the outlet alone while the article isn't in a story yet.
    credibility: {
        type: new mongoose.Schema({
            score: Number, // 1..99 (%)
            label: { type: String, enum: ['high', 'medium', 'low', 'false', 'opinion'] },
            level: { type: String, enum: ['basic', 'full', 'factcheck', 'human'] },
            checkedAt: Date,
        }, { _id: false }),
        default: undefined,
    },
});

// Create unique index on URL to prevent duplicate articles
articleSchema.index({ url: 1 }, { unique: true });
// TTL: documents without expiresAt (user-created, pinned) never expire.
articleSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
// Latest-feed queries: newest first, filtered by language.
articleSchema.index({ lang: 1, publishedAt: -1 });
// Local feed and entity follow (phase 2).
articleSchema.index({ state: 1, publishedAt: -1 }, { sparse: true });
articleSchema.index({ 'entities.name': 1, publishedAt: -1 }, { sparse: true });
articleSchema.index({ storyId: 1 }, { sparse: true });

/** Keep an article forever once a user has bookmarked or reacted to it. */
articleSchema.statics.pin = function (articleId) {
    return this.updateOne({ _id: articleId, expiresAt: { $exists: true } }, { $unset: { expiresAt: 1 } });
};

articleSchema.virtual("timeAgo").get(function () {
    const now = new Date();
    const diffInSeconds = Math.floor((now - this.publishedAt) / 1000);
    if (diffInSeconds < 60) return `${diffInSeconds} seconds ago`;
    const diffInMinutes = Math.floor(diffInSeconds / 60);
    if (diffInMinutes < 60) return `${diffInMinutes} minutes ago`;
    const diffInHours = Math.floor(diffInMinutes / 60);
    if (diffInHours < 24) return `${diffInHours} hours ago`;
    const diffInDays = Math.floor(diffInHours / 24);
    if (diffInDays < 7) return `${diffInDays} days ago`;
    return `${Math.floor(diffInDays / 7)} weeks ago`;
});

articleSchema.pre("save", function (next) {
    if (this.isNew) {
        this.publishedAt = new Date(this.publishedAt);
    }
    next();
});

module.exports = mongoose.model("Article", articleSchema);
const mongoose = require('mongoose');

const citationSchema = new mongoose.Schema(
    {
        n: Number,
        articleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article' },
        title: String,
        sourceName: String,
        url: String,
    },
    { _id: false },
);

const messageSchema = new mongoose.Schema(
    {
        role: { type: String, enum: ['user', 'assistant'], required: true },
        content: { type: String, required: true },
        action: { type: String },
        citations: { type: [citationSchema], default: undefined },
        followUps: { type: [String], default: undefined },
        at: { type: Date, default: Date.now },
    },
    { _id: false },
);

/**
 * One conversation about one article. The article is snapshotted, so chats about
 * articles that are not in our store (e.g. old bookmarks) still have context.
 */
const threadSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        articleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article' },
        articleUrl: { type: String, required: true },
        article: {
            title: String,
            description: String,
            content: String,
            sourceName: String,
            url: String,
            urlToImage: String,
            publishedAt: Date,
            lang: String,
        },
        lang: { type: String }, // reply language (the reader's app language)
        messages: { type: [messageSchema], default: [] },
        createdAt: { type: Date, default: Date.now },
        updatedAt: { type: Date, default: Date.now },
        expiresAt: { type: Date }, // 30 days after the last message
    },
    { versionKey: false, collection: 'chat_threads' },
);

threadSchema.index({ userId: 1, articleUrl: 1, updatedAt: -1 });
threadSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.ChatThread || mongoose.model('ChatThread', threadSchema);

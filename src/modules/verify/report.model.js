const mongoose = require('mongoose');

/**
 * A reader's "this looks fake / misleading" report on an article. One per user
 * per article. weight is fixed when filed (reporter's track record and account
 * age, see reports.js); outcome is set when a reviewer gives the story a verdict.
 */
const reportSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        articleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Article', required: true },
        storyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Story' },
        reason: { type: String, enum: ['fake', 'misleading', 'old', 'other'], required: true },
        note: { type: String, trim: true, maxlength: 300 },
        evidenceUrl: { type: String, trim: true, maxlength: 500 },
        weight: { type: Number, default: 0 },
        newAccount: { type: Boolean, default: false },
        outcome: { type: String, enum: ['pending', 'upheld', 'rejected'], default: 'pending' },
        at: { type: Date, default: Date.now },
    },
    { versionKey: false, collection: 'reports' },
);

reportSchema.index({ userId: 1, articleId: 1 }, { unique: true });
reportSchema.index({ storyId: 1, at: -1 });
reportSchema.index({ userId: 1, at: -1 });

module.exports = mongoose.models.Report || mongoose.model('Report', reportSchema);

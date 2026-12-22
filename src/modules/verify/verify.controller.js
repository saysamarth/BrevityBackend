/**
 * Verification endpoints (mounted at /api/verify):
 *   GET  /articles/:id          public: an article's credibility + its story's evidence ("How we checked")
 *   POST /reports               auth: report an article as fake / misleading / old
 *   GET  /review/access         auth: { reviewer } so the app knows whether to show the Review screen
 *   GET  /review/queue          reviewer: stories awaiting review
 *   GET  /review/stories/:id    reviewer: evidence for one story
 *   POST /review/stories/:id    reviewer: verdict { verdict, note, url } or { clear: true }
 */
const mongoose = require('mongoose');
const gate = require('./gate');
const { fileReport } = require('./reports');
const review = require('./review');
const { toApiVerification } = require('../stories/story.controller');

const send = (res, { status, body }) => res.status(status).json(body);

async function getArticleVerification(req, res, next) {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid article id' });
    try {
        const Article = require('../news/article.model');
        const Story = require('../stories/story.model');
        const article = await Article.findById(req.params.id).select('_id storyId sourceName credibility').lean();
        if (!article) return res.status(404).json({ success: false, message: 'Article not found' });
        let verification = null;
        if (gate.showing()) {
            const story = article.storyId
                ? await Story.findById(article.storyId).select('verification factChecks voices independentSources').lean()
                : null;
            verification = story?.verification
                ? { ...toApiVerification(story), independentSources: story.independentSources ?? null, storyId: String(story._id) }
                : article.credibility
                    ? {
                        score: article.credibility.score,
                        label: article.credibility.label,
                        level: article.credibility.level,
                        checkedAt: article.credibility.checkedAt,
                        reasons: [
                            { code: 'source', text: `Reported by ${article.sourceName}`, params: { source: article.sourceName }, url: null },
                            { code: 'pending', text: 'Not yet compared with other outlets', params: {}, url: null },
                        ],
                        factChecks: [],
                        voices: [],
                        independentSources: null,
                        storyId: null,
                    }
                    : null;
        }
        res.set('Cache-Control', 'public, max-age=120, s-maxage=300');
        return res.json({ success: true, data: { verification } });
    } catch (error) {
        return next(error);
    }
}

async function postReport(req, res, next) {
    try {
        return send(res, await fileReport({ user: req.user, body: req.body }));
    } catch (error) {
        return next(error);
    }
}

function getAccess(req, res) {
    return res.json({ success: true, data: { reviewer: req.user?.role === 'reviewer' } });
}

async function getQueue(req, res, next) {
    try {
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
        return res.json({ success: true, data: { stories: await review.reviewQueue({ limit }) } });
    } catch (error) {
        return next(error);
    }
}

async function getReviewStory(req, res, next) {
    try {
        const data = await review.reviewDetail(req.params.id);
        if (!data) return res.status(404).json({ success: false, message: 'Story not found' });
        return res.json({ success: true, data });
    } catch (error) {
        return next(error);
    }
}

async function postVerdict(req, res, next) {
    try {
        return send(res, await review.setVerdict(req.params.id, { user: req.user, body: req.body }));
    } catch (error) {
        return next(error);
    }
}

module.exports = { getArticleVerification, postReport, getAccess, getQueue, getReviewStory, postVerdict };

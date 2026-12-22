const mongoose = require('mongoose');
const Article = require('../news/article.model');
const { renderSharePage, renderNotFound } = require('./sharePage');

const FIELDS = '_id title description url urlToImage sourceName publishedAt lang storyId credibility';

/** Public base URL for share links (the deployed backend), without trailing slash. */
function publicBaseUrl(req, env = process.env) {
    const configured = (env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    if (configured) return configured;
    return `${req.protocol}://${req.get('host')}`;
}

const shareUrlFor = (req, articleId) => `${publicBaseUrl(req)}/n/${articleId}`;

/** GET /n/:id: the web page behind a shared link. */
async function getSharePage(req, res, next) {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
        return res.status(404).type('html').send(renderNotFound());
    }
    try {
        const article = await Article.findById(id).select(FIELDS).lean();
        if (!article) return res.status(404).type('html').send(renderNotFound());
        let coverage = [];
        if (article.storyId) {
            const others = await Article.find({ storyId: article.storyId, _id: { $ne: article._id } })
                .select('title url sourceName publishedAt')
                .sort({ publishedAt: -1 })
                .limit(20)
                .lean();
            const seen = new Set([article.sourceName]);
            coverage = others.filter((a) => !seen.has(a.sourceName) && seen.add(a.sourceName));
        }
        res.set('Cache-Control', 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400');
        // Pages show publisher images and are read by link-preview crawlers.
        res.set('Content-Security-Policy', "default-src 'none'; img-src https: http: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        const credibility = require('../verify/gate').apiCredibility(article);
        return res.type('html').send(renderSharePage({ article, pageUrl: shareUrlFor(req, article._id), coverage, credibility }));
    } catch (error) {
        return next(error);
    }
}

module.exports = { getSharePage, shareUrlFor, publicBaseUrl };

const Article = require('../news/article.model');
const { toApiArticle } = require('../feed/feed.controller');
const { searchArticleIds } = require('./search.service');
const gate = require('../verify/gate');

const LANG_RE = /^[a-z]{2,3}$/;
const FIELDS = '_id title description url urlToImage publishedAt sourceId sourceName author content lang category region state city scope entities storyId credibility';

/** Validate query params. Throws {status:400}. */
function parseSearchQuery(query = {}) {
    const bad = (message) => Object.assign(new Error(message), { status: 400 });
    const q = String(query.q || '').trim();
    if (q.length < 2) throw bad('q must be at least 2 characters');
    if (q.length > 200) throw bad('q must be at most 200 characters');
    const langs = query.lang ? String(query.lang).toLowerCase().split(',').map((l) => l.trim()).filter(Boolean) : [];
    if (langs.length > 10 || !langs.every((l) => LANG_RE.test(l))) throw bad('lang must be comma-separated ISO 639 codes, e.g. "en,hi"');
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(query.pageSize, 10) || 20));
    const days = Math.min(30, Math.max(1, parseInt(query.days, 10) || 30));
    return { q, langs, page, pageSize, days };
}

/** GET /api/feed/search?q=&lang=en,hi&page=&pageSize=&days= */
async function searchFeed(req, res, next) {
    let p;
    try {
        p = parseSearchQuery(req.query);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }
    try {
        const { ids, mode } = await searchArticleIds({
            q: p.q,
            langs: p.langs,
            days: p.days,
            Article,
            dailyBudget: Number(process.env.SEARCH_EMBED_DAILY_BUDGET) || 150,
        });
        const pageIds = ids.slice((p.page - 1) * p.pageSize, p.page * p.pageSize);
        const docs = await Article.find({ _id: { $in: pageIds }, ...gate.visibleFilter() }).select(FIELDS).lean();
        const byId = new Map(docs.map((d) => [String(d._id), d]));
        res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=900');
        return res.json({
            success: true,
            data: {
                articles: pageIds.map((id) => byId.get(id)).filter(Boolean).map(toApiArticle),
                totalResults: ids.length,
                query: p.q,
                mode,
                page: p.page,
                pageSize: p.pageSize,
                hasMore: p.page * p.pageSize < ids.length,
            },
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        return next(error);
    }
}

module.exports = { searchFeed, parseSearchQuery };

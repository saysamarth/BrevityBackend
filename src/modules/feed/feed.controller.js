/**
 * Feeds served from our own article store (filled by jobs/ingest.js).
 *
 * Responses keep the NewsAPI-style shape the app already parses:
 *   { success, data: { articles: [{ title, description, url, urlToImage,
 *     publishedAt, source: { id, name }, author, content, ... }], page,
 *     pageSize, hasMore }, timestamp }
 */
const Article = require('../news/article.model');
const gate = require('../verify/gate');

const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 20;
const LANG_RE = /^[a-z]{2,3}$/;

/**
 * App tab → stored categories. The classifier (src/modules/ingest/classifier.js)
 * sets category; articles it hasn't reached yet keep the feed's hint from
 * config/sources.json (national, government, …). "general" = everything.
 */
const CATEGORY_MAP = {
    general: null,
    politics: ['politics', 'national', 'government'],
    business: ['business'],
    technology: ['technology'],
    sports: ['sports'],
    entertainment: ['entertainment'],
    health: ['health'],
    world: ['world'],
    science: ['science'],
    education: ['education'],
    environment: ['environment'],
    crime: ['crime'],
    lifestyle: ['lifestyle'],
};

/** Parse and validate query params into a Mongo filter + paging. Throws {status:400}. */
function buildFeedQuery(query = {}, now = new Date()) {
    const bad = (message) => Object.assign(new Error(message), { status: 400 });

    const category = (query.category || 'general').toLowerCase();
    if (!Object.hasOwn(CATEGORY_MAP, category)) throw bad(`Unknown category "${category}". Use one of: ${Object.keys(CATEGORY_MAP).join(', ')}`);

    const langs = String(query.lang || 'en').toLowerCase().split(',').map((l) => l.trim()).filter(Boolean);
    if (!langs.length || langs.length > 10 || !langs.every((l) => LANG_RE.test(l))) throw bad('lang must be comma-separated ISO 639 codes, e.g. "en,hi"');

    const page = Math.max(1, parseInt(query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(query.pageSize, 10) || DEFAULT_PAGE_SIZE));

    const filter = {
        origin: 'ingest',
        lang: langs.length === 1 ? langs[0] : { $in: langs },
        publishedAt: { $lte: now },
    };
    // The app renders image cards, so default to articles that have one.
    // requireImage=false includes the rest (e.g. PIB releases, some regional feeds).
    const requireImage = !['false', '0', 'no'].includes(String(query.requireImage ?? 'true').toLowerCase());
    if (requireImage) filter.urlToImage = { $nin: [null, ''] };
    const cats = CATEGORY_MAP[category];
    if (cats) filter.category = cats.length === 1 ? cats[0] : { $in: cats };
    // Only scored articles above the hide line, once enforcement is on.
    Object.assign(filter, gate.visibleFilter());

    return { filter, page, pageSize, skip: (page - 1) * pageSize, category, langs };
}

function toApiArticle(doc) {
    return {
        id: String(doc._id),
        title: doc.title,
        description: doc.description || '',
        url: doc.url,
        urlToImage: doc.urlToImage || null,
        publishedAt: doc.publishedAt,
        source: { id: doc.sourceId || null, name: doc.sourceName },
        sourceName: doc.sourceName,
        author: doc.author || null,
        content: doc.content || doc.description || '',
        lang: doc.lang,
        category: doc.category || null,
        region: doc.region || null,
        state: doc.state || null,
        city: doc.city || null,
        scope: doc.scope || null,
        entities: (doc.entities || []).map((e) => e.name),
        storyId: doc.storyId ? String(doc.storyId) : null,
        // { score, label, level } once VERIFY_SHOW / VERIFY_ENFORCE is on (src/modules/verify/gate.js)
        credibility: gate.apiCredibility(doc) || null,
    };
}

const FIELDS = '_id title description url urlToImage publishedAt sourceId sourceName author content lang category region state city scope entities storyId credibility';

/** GET /api/feed/latest?category=&lang=en,hi&page=&pageSize=&requireImage= */
async function getLatestFeed(req, res, next) {
    let q;
    try {
        q = buildFeedQuery(req.query);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }
    try {
        // Fetch one extra row to know whether another page exists.
        const docs = await Article.find(q.filter)
            .sort({ publishedAt: -1, _id: -1 })
            .skip(q.skip)
            .limit(q.pageSize + 1)
            .select(FIELDS)
            .lean();
        const hasMore = docs.length > q.pageSize;
        // Same response for every user → let Vercel's edge cache it briefly.
        res.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=600');
        return res.json({
            success: true,
            data: {
                articles: docs.slice(0, q.pageSize).map(toApiArticle),
                category: q.category,
                lang: q.langs,
                page: q.page,
                pageSize: q.pageSize,
                hasMore,
            },
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        return next(error);
    }
}

module.exports = { getLatestFeed, buildFeedQuery, toApiArticle, CATEGORY_MAP, MAX_PAGE_SIZE };

/**
 * Search over our own article store (replaces NewsAPI /everything).
 *
 * Hybrid ranking:
 *   - semantic: the query is embedded (RETRIEVAL_QUERY) and matched with Atlas
 *     $vectorSearch, so "RBI rate cut" finds "repo rate unchanged" and a Hindi
 *     query finds English coverage;
 *   - keyword: a case-insensitive title/entity match, so exact names
 *     ("Kohli", "ISRO") always surface, and search still works when the
 *     embedding quota is spent or the LLM is down.
 *
 * Query embeddings share Gemini's free daily quota with the ingest job, so they
 * have their own small budget (SEARCH_EMBED_DAILY_BUDGET) and are cached for a
 * week in `search_cache` (most searches repeat).
 */
const mongoose = require('mongoose');
const { VECTOR_INDEX_NAME } = require('../ingest/vectorIndex');
const { normalize } = require('../ingest/embedder');
const { getUsage, addUsage } = require('../ingest/quota');

const DAY = 864e5;
// Query↔article cosines from gemini-embedding-001 are compressed (good matches
// ~0.65-0.77, a nonsense query still tops out ~0.61), so an absolute floor alone
// can't tell relevant from noise. Measured on live queries, Dec 2026:
const MIN_COSINE = 0.6; // absolute floor
const RELATIVE_WINDOW = 0.06; // keep hits within this of the best hit
const NOISE_TOP = 0.63; // a best hit below this…
const NOISE_SPREAD = 0.03; // …with the 10th hit this close means "nothing relevant"
const KEYWORD_BOOST = 0.12;
const MAX_RESULTS = 60;

const cacheSchema = new mongoose.Schema(
    {
        _id: String, // normalised query
        embedding: { type: [Number], default: undefined },
        model: String,
        hits: { type: Number, default: 0 },
        expiresAt: { type: Date, index: { expireAfterSeconds: 0 } },
    },
    { versionKey: false, collection: 'search_cache' },
);
const SearchCache = mongoose.models.SearchCache || mongoose.model('SearchCache', cacheSchema);

/** Lowercase, collapse spaces, strip punctuation that doesn't change meaning. */
function normalizeQuery(q) {
    return String(q || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/[“”"'`’‘!?.,;:()[\]{}]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const STOPWORDS = new Set((
    'the a an and or of for to in on at by with from about into over after before is are was were be been '
    + 'news latest today what why how who when where which this that these those it its as not no new '
    + 'का की के में से और है हैं को पर एक यह वह भी'
).split(' '));

/** One regex per meaningful query word (stopwords and 1-letter words dropped), max 6. */
function keywordRegexes(q) {
    const words = q.split(' ').filter((w) => w.length >= 2 && !STOPWORDS.has(w));
    return [...new Set(words)].slice(0, 6).map((w) => new RegExp(escapeRegex(w), 'i'));
}

/**
 * Query vector from cache, else embed within budget. Returns null when the
 * budget is spent or embedding fails (the caller falls back to keywords).
 */
async function queryVector(q, { llm, now = new Date(), dailyBudget, cache = SearchCache, usage = { getUsage, addUsage } }) {
    const cached = await cache.findById(q).lean();
    if (cached?.embedding?.length) {
        cache.updateOne({ _id: q }, { $inc: { hits: 1 } }).catch(() => {});
        return { vector: cached.embedding, source: 'cache' };
    }
    if ((await usage.getUsage('embed_query', { now })) >= dailyBudget) return { vector: null, source: 'budget' };
    try {
        const provider = llm || require('../../providers/llm').getLLM();
        await usage.addUsage('embed_query', 1, { now });
        const [vec] = await provider.embed([q], { taskType: 'RETRIEVAL_QUERY', timeoutMs: 8000 });
        if (!vec?.length) return { vector: null, source: 'error' };
        const vector = normalize(vec);
        await cache.updateOne(
            { _id: q },
            { $set: { embedding: vector, model: provider.embeddingModel, expiresAt: new Date(now.getTime() + 7 * DAY) }, $inc: { hits: 1 } },
            { upsert: true },
        );
        return { vector, source: 'embed' };
    } catch {
        return { vector: null, source: 'error' };
    }
}

/**
 * Merge semantic and keyword hits into one ranked list.
 * @param {{_id, cos:number, publishedAt}[]} vectorHits
 * @param {{_id, publishedAt}[]} keywordHits
 */
/** Drop vector hits that are noise: below the floor, far from the best, or a flat (nonsense) list. */
function relevantVectorHits(hits) {
    const sorted = [...hits].sort((a, b) => b.cos - a.cos);
    if (!sorted.length) return [];
    const top = sorted[0].cos;
    const tenth = sorted[Math.min(9, sorted.length - 1)].cos;
    if (top < NOISE_TOP && sorted.length >= 10 && top - tenth < NOISE_SPREAD) return [];
    const cutoff = Math.max(MIN_COSINE, top - RELATIVE_WINDOW);
    return sorted.filter((h) => h.cos >= cutoff);
}

function mergeResults(vectorHits, keywordHits, { now = new Date() } = {}) {
    const byId = new Map();
    for (const h of relevantVectorHits(vectorHits)) byId.set(String(h._id), { ...h, score: h.cos });
    for (const h of keywordHits) {
        const id = String(h._id);
        const prev = byId.get(id);
        if (prev) prev.score += KEYWORD_BOOST;
        else byId.set(id, { ...h, score: MIN_COSINE + KEYWORD_BOOST });
    }
    // Light recency nudge: up to +0.05 for today's news, fading over a week.
    for (const r of byId.values()) {
        const ageDays = Math.max(0, (now - new Date(r.publishedAt)) / DAY);
        r.score += 0.05 * Math.max(0, 1 - ageDays / 7);
    }
    return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, MAX_RESULTS);
}

/**
 * @param {object} p
 * @param {string} p.q raw query
 * @param {string[]} [p.langs] restrict to these languages (default: all)
 * @param {number} [p.days=30]
 * @returns {Promise<{ids: string[], mode: 'hybrid'|'keyword', embedSource: string}>}
 */
async function searchArticleIds({ q, langs, days = 30, Article, now = new Date(), dailyBudget = 150, llm, cache, usage }) {
    const query = normalizeQuery(q);
    const since = new Date(now.getTime() - days * DAY);
    const base = { origin: 'ingest', publishedAt: { $gte: since, $lte: now } };
    if (langs?.length) base.lang = langs.length === 1 ? langs[0] : { $in: langs };

    const regexes = keywordRegexes(query);
    const wordMatch = (re) => ({ $or: [{ title: re }, { 'entities.name': re }] });
    const findKeyword = (cond) => Article.find({ ...base, ...cond }).sort({ publishedAt: -1 }).limit(30).select('_id publishedAt').lean();
    // Every word must match; if that finds nothing, any word of a multi-word query.
    const keywordPromise = (async () => {
        if (!regexes.length) return [];
        const all = await findKeyword({ $and: regexes.map(wordMatch) });
        return all.length || regexes.length < 2 ? all : findKeyword({ $or: regexes.map(wordMatch) });
    })();

    const { vector, source } = await queryVector(query, { llm, now, dailyBudget, cache, usage });
    let vectorHits = [];
    if (vector) {
        const filter = { publishedAt: { $gte: since, $lte: now } };
        if (base.lang) filter.lang = base.lang;
        const rows = await Article.aggregate([
            { $vectorSearch: { index: VECTOR_INDEX_NAME, path: 'embedding', queryVector: vector, numCandidates: 200, limit: 40, filter } },
            { $project: { publishedAt: 1, score: { $meta: 'vectorSearchScore' } } },
        ]);
        vectorHits = rows.map((r) => ({ _id: r._id, publishedAt: r.publishedAt, cos: 2 * r.score - 1 }));
    }
    const merged = mergeResults(vectorHits, await keywordPromise, { now });
    return { ids: merged.map((r) => String(r._id)), mode: vector ? 'hybrid' : 'keyword', embedSource: source };
}

module.exports = { searchArticleIds, mergeResults, relevantVectorHits, normalizeQuery, keywordRegexes, queryVector, SearchCache, MIN_COSINE };

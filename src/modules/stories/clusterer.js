/**
 * Story clustering: group articles about the same event across outlets and
 * languages, using the embeddings the ingest job already stores.
 *
 * For each embedded article without a story (oldest first):
 *   1. find its nearest neighbours published within ±windowHours, via Atlas
 *      $vectorSearch plus the articles clustered earlier in this same run
 *      (the vector index lags writes by a few seconds);
 *   2. if the closest neighbour that already has a story is similar enough,
 *      join that story; otherwise start a new one.
 * Then recompute every touched story from its member articles.
 *
 * Thresholds were calibrated on 352 real articles (Dec 2026, gemini-embedding-001,
 * 768 dims): same-event pairs sit at cosine >= ~0.86 within a language and
 * ~0.84-0.86 across languages; below ~0.84 different events start to mix.
 */
const mongoose = require('mongoose');
const { cosine } = require('../ingest/embedder');
const { VECTOR_INDEX_NAME } = require('../ingest/vectorIndex');
const { independence } = require('../verify/independence');

const HOUR = 3600e3;
const VELOCITY_WINDOW_H = 6;
const STORY_TTL_DAYS = 30;

/** Convert Atlas's cosine vectorSearchScore ((1 + cos) / 2) back to cosine. */
const scoreToCosine = (score) => 2 * score - 1;

/**
 * Default neighbour search: Atlas $vectorSearch on articles.embedding.
 * @returns {Promise<{_id, storyId, lang, cos:number}[]>}
 */
function atlasNeighbourSearch(Article) {
    return async (vector, { from, to, limit = 8 }) => {
        const rows = await Article.aggregate([
            {
                $vectorSearch: {
                    index: VECTOR_INDEX_NAME,
                    path: 'embedding',
                    queryVector: vector,
                    numCandidates: 120,
                    limit,
                    filter: { publishedAt: { $gte: from, $lte: to } },
                },
            },
            { $project: { storyId: 1, lang: 1, score: { $meta: 'vectorSearchScore' } } },
        ]);
        return rows.map((r) => ({ _id: r._id, storyId: r.storyId, lang: r.lang, cos: scoreToCosine(r.score) }));
    };
}

/**
 * Pick the story to join, or null.
 * @param {object} doc  the article being clustered ({ _id, lang })
 * @param {object[]} neighbours  [{ _id, storyId, lang, cos }]
 */
function chooseStory(doc, neighbours, { sameLangThreshold, crossLangThreshold }) {
    let best = null;
    for (const n of neighbours) {
        if (!n.storyId || String(n._id) === String(doc._id)) continue;
        const threshold = n.lang && doc.lang && n.lang !== doc.lang ? crossLangThreshold : sameLangThreshold;
        if (n.cos >= threshold && (!best || n.cos > best.cos)) best = n;
    }
    return best ? best.storyId : null;
}

/** Lead article: trusted, with an image, earliest. */
function pickLead(articles) {
    return [...articles].sort((a, b) =>
        (b.urlToImage ? 1 : 0) - (a.urlToImage ? 1 : 0)
        || (b.trust || 0) - (a.trust || 0)
        || new Date(a.publishedAt) - new Date(b.publishedAt))[0];
}

/**
 * Story fields from its member articles.
 * @param {object} [opts]
 * @param {Map<string,string>} [opts.owners] sourceId -> owner group (default: config/sources.json)
 */
function summarizeStory(articles, now = new Date(), { owners } = {}) {
    const lead = pickLead(articles);
    const times = articles.map((a) => new Date(a.publishedAt).getTime());
    const lastSeen = new Date(Math.max(...times));
    const since = now.getTime() - VELOCITY_WINDOW_H * HOUR;
    const recentSources = new Set(articles.filter((a) => new Date(a.publishedAt).getTime() >= since).map((a) => a.sourceName));
    const categories = articles.map((a) => a.category).filter(Boolean);
    const topCategory = categories.sort((a, b) =>
        categories.filter((c) => c === b).length - categories.filter((c) => c === a).length)[0];
    return {
        title: lead.title,
        leadArticleId: lead._id,
        category: lead.category || topCategory,
        state: lead.state || articles.find((a) => a.state)?.state,
        articleCount: articles.length,
        sourceCount: new Set(articles.map((a) => a.sourceName)).size,
        // Distinct owners/agencies after collapsing sister outlets and wire copies.
        ...independence(articles, owners ? { owners } : undefined),
        sourceIds: [...new Set(articles.map((a) => a.sourceId).filter(Boolean))],
        langs: [...new Set(articles.map((a) => a.lang).filter(Boolean))],
        firstSeen: new Date(Math.min(...times)),
        lastSeen,
        velocity: Math.round((recentSources.size / VELOCITY_WINDOW_H) * 100) / 100,
        updatedAt: now,
        expiresAt: new Date(Math.max(now.getTime(), lastSeen.getTime()) + STORY_TTL_DAYS * 24 * HOUR),
    };
}

/** Recompute the given stories from their member articles. */
async function refreshStories(storyIds, { Article, Story, now = new Date(), owners }) {
    if (!storyIds.length) return 0;
    const members = await Article.find({ storyId: { $in: storyIds } })
        .select('_id storyId title description author sourceId sourceName lang category state trust urlToImage publishedAt')
        .lean();
    const byStory = new Map();
    for (const a of members) {
        const key = String(a.storyId);
        if (!byStory.has(key)) byStory.set(key, []);
        byStory.get(key).push(a);
    }
    const ops = [...byStory].map(([id, arts]) => ({
        updateOne: { filter: { _id: arts[0].storyId }, update: { $set: summarizeStory(arts, now, { owners }) }, upsert: true },
    }));
    if (ops.length) await Story.bulkWrite(ops, { ordered: false });
    return ops.length;
}

/**
 * Assign stories to embedded, unclustered articles.
 * @returns {Promise<{pending:number, clustered:number, joined:number, created:number, stories:number}>}
 */
async function clusterPending({
    Article,
    Story = require('./story.model'),
    now = new Date(),
    perRunCap = 400,
    windowHours = 48,
    sameLangThreshold = 0.86,
    crossLangThreshold = 0.85,
    search,
}) {
    const filter = { origin: 'ingest', embedding: { $exists: true }, storyId: { $exists: false } };
    const pending = await Article.countDocuments(filter);
    if (!pending || !perRunCap) return { pending, clustered: 0, joined: 0, created: 0, stories: 0 };

    const docs = await Article.find(filter)
        .sort({ publishedAt: 1, _id: 1 })
        .limit(perRunCap)
        .select('+embedding _id lang publishedAt')
        .lean();
    const neighbours = search || atlasNeighbourSearch(Article);
    const thresholds = { sameLangThreshold, crossLangThreshold };

    const done = []; // this run's clustered docs: { _id, lang, publishedAt, embedding, storyId }
    const touched = new Set();
    let joined = 0;
    let created = 0;
    const ops = [];

    for (const doc of docs) {
        const t = new Date(doc.publishedAt).getTime();
        const from = new Date(t - windowHours * HOUR);
        const to = new Date(t + windowHours * HOUR);
        const remote = await neighbours(doc.embedding, { from, to });
        const local = done
            .filter((d) => Math.abs(new Date(d.publishedAt).getTime() - t) <= windowHours * HOUR)
            .map((d) => ({ _id: d._id, storyId: d.storyId, lang: d.lang, cos: cosine(doc.embedding, d.embedding) }));

        let storyId = chooseStory(doc, [...remote, ...local], thresholds);
        if (storyId) {
            joined++;
        } else {
            storyId = new mongoose.Types.ObjectId();
            created++;
        }
        touched.add(String(storyId));
        done.push({ ...doc, storyId });
        ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { storyId } } } });
    }

    if (ops.length) await Article.bulkWrite(ops, { ordered: false });
    const ids = [...touched].map((id) => new mongoose.Types.ObjectId(id));
    const stories = await refreshStories(ids, { Article, Story, now });
    return { pending, clustered: docs.length, joined, created, stories };
}

module.exports = {
    clusterPending,
    chooseStory,
    summarizeStory,
    refreshStories,
    atlasNeighbourSearch,
    scoreToCosine,
    VELOCITY_WINDOW_H,
};

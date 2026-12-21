/**
 * Persist RawItems (from src/providers/sources) as Article documents.
 *
 * Idempotent: upsert by canonical URL with $setOnInsert, so re-running the
 * ingest job never duplicates or overwrites, and an article a user already
 * saved (origin "user", no expiresAt) is left untouched.
 */
const DEFAULT_TTL_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Map one RawItem to the fields of a new Article document. */
function toArticleDoc(raw, { now = new Date(), ttlDays = DEFAULT_TTL_DAYS } = {}) {
    return {
        title: raw.title,
        description: raw.description || '',
        url: raw.url,
        urlToImage: raw.imageUrl || null,
        publishedAt: raw.publishedAt || now,
        sourceName: raw.sourceName,
        author: raw.author || undefined,
        content: raw.description || '',
        origin: 'ingest',
        sourceId: raw.sourceId,
        lang: raw.lang,
        region: raw.region || undefined,
        category: raw.categoryHint || undefined,
        trust: raw.trust,
        ingestedAt: now,
        expiresAt: new Date(now.getTime() + ttlDays * DAY_MS),
    };
}

/**
 * Build bulkWrite ops. The same story often appears in several feeds of one
 * publisher (e.g. national + business); keep the first (feeds are listed in
 * priority order in config/sources.json).
 */
function buildUpsertOps(items, opts) {
    const seen = new Set();
    const ops = [];
    for (const raw of items) {
        if (!raw?.url || !raw.title || seen.has(raw.url)) continue;
        seen.add(raw.url);
        ops.push({
            updateOne: {
                filter: { url: raw.url },
                update: { $setOnInsert: toArticleDoc(raw, opts) },
                upsert: true,
            },
        });
    }
    return ops;
}

/**
 * @param {object[]} items RawItems
 * @param {object} [opts]
 * @param {object} [opts.model] Article model (injectable for tests)
 * @param {number} [opts.batchSize=500]
 * @returns {Promise<{received:number, unique:number, inserted:number, existing:number}>}
 */
async function upsertRawItems(items, { model, batchSize = 500, ...docOpts } = {}) {
    const Article = model || require('./article.model');
    const ops = buildUpsertOps(items, docOpts);
    let inserted = 0;
    let existing = 0;
    for (let i = 0; i < ops.length; i += batchSize) {
        const res = await Article.bulkWrite(ops.slice(i, i + batchSize), { ordered: false });
        inserted += res.upsertedCount || 0;
        existing += res.matchedCount || 0;
    }
    return { received: items.length, unique: ops.length, inserted, existing };
}

module.exports = { upsertRawItems, buildUpsertOps, toArticleDoc, DEFAULT_TTL_DAYS };

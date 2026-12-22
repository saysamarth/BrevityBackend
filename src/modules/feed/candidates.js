/**
 * Candidate generation for For You: several cheap pools, merged and filtered.
 *
 *   similar   Atlas $vectorSearch with the user's posVec
 *   trending  articles of the most widely covered stories of the last 24h
 *   topics    latest in the user's top categories
 *   entities  latest mentioning the user's top entities
 *   local     latest from the user's state
 *   fresh     latest overall (also the exploration pool)
 *
 * Everything is limited to the user's languages, the last 72h, articles with an
 * image (the app renders image cards), and excludes seen articles, hidden
 * publishers and muted categories.
 */
const { VECTOR_INDEX_NAME } = require('../ingest/vectorIndex');
const gate = require('../verify/gate');

const HOUR = 3600e3;
const FIELDS = '+embedding _id title description url urlToImage publishedAt sourceId sourceName author content lang category region state city scope entities storyId trust credibility';

const topKeys = (kv, n) => (kv || []).filter((x) => x.v > 0.5).sort((a, b) => b.v - a.v).slice(0, n).map((x) => x.k);

async function gatherCandidates({ profile, langs, now = new Date(), Article, Story, maxAgeHours = 72 }) {
    const since = new Date(now.getTime() - maxAgeHours * HOUR);
    const base = {
        origin: 'ingest',
        lang: { $in: langs },
        publishedAt: { $gte: since, $lte: now },
        urlToImage: { $nin: [null, ''] },
        ...gate.visibleFilter(),
    };
    const idsOf = (q, sort, limit) => Article.find(q).sort(sort).limit(limit).select('_id').lean();
    const latest = { publishedAt: -1 };

    const pools = {};
    const tasks = [];
    const add = (name, promise) => tasks.push(promise.then((rows) => { pools[name] = rows.map((r) => String(r._id)); }));

    if (profile.posVec?.length) {
        add('similar', Article.aggregate([
            {
                $vectorSearch: {
                    index: VECTOR_INDEX_NAME,
                    path: 'embedding',
                    queryVector: profile.posVec,
                    numCandidates: 500,
                    limit: 150,
                    filter: { lang: { $in: langs }, publishedAt: { $gte: since, $lte: now } },
                },
            },
            { $project: { _id: 1 } },
        ]));
    }
    add('trending', Story.find({ lastSeen: { $gte: new Date(now.getTime() - 24 * HOUR) }, sourceCount: { $gte: 2 } })
        .sort({ sourceCount: -1, lastSeen: -1 })
        .limit(40)
        .select('_id')
        .lean()
        .then((stories) => (stories.length ? idsOf({ ...base, storyId: { $in: stories.map((s) => s._id) } }, latest, 120) : [])));
    const cats = topKeys(profile.categoryAff, 3);
    if (cats.length) add('topics', idsOf({ ...base, category: { $in: cats } }, latest, 90));
    const ents = topKeys(profile.entityAff, 6);
    if (ents.length) add('entities', idsOf({ ...base, 'entities.name': { $in: ents } }, latest, 40));
    if (profile.prefs?.state) add('local', idsOf({ ...base, state: profile.prefs.state }, latest, 40));
    add('fresh', idsOf(base, latest, 100));
    await Promise.all(tasks);

    const poolOf = new Map();
    for (const [name, ids] of Object.entries(pools)) {
        for (const id of ids) {
            if (!poolOf.has(id)) poolOf.set(id, new Set());
            poolOf.get(id).add(name);
        }
    }
    const seen = new Set((profile.seen || []).map((s) => String(s.id)));
    const ids = [...poolOf.keys()].filter((id) => !seen.has(id));

    const docs = await Article.find({
        ...base,
        _id: { $in: ids },
        ...(profile.hiddenSources?.length ? { sourceName: { $nin: profile.hiddenSources } } : {}),
        ...(profile.mutedCategories?.length ? { category: { $nin: profile.mutedCategories } } : {}),
    }).select(FIELDS).lean();

    const storyIds = [...new Set(docs.map((d) => d.storyId).filter(Boolean).map(String))];
    const stories = storyIds.length
        ? await Story.find({ _id: { $in: storyIds } }).select('_id sourceCount lastSeen velocity').lean()
        : [];
    const storyById = new Map(stories.map((s) => [String(s._id), s]));

    return docs.map((d) => ({
        ...d,
        story: d.storyId ? storyById.get(String(d.storyId)) : undefined,
        pools: [...(poolOf.get(String(d._id)) || [])],
    }));
}

module.exports = { gatherCandidates, topKeys };

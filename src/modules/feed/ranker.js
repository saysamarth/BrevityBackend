/**
 * For You ranker: pure functions (no I/O), so every rule is unit-tested.
 *
 *   score = 0.45·like(posVec) − 0.25·like(negVec) + 0.15·freshness + 0.10·storyHeat
 *         + 0.10·credibility + affinity boosts (category, publisher, entities, home state)
 *
 * then a greedy MMR re-rank that trades score against similarity to what is
 * already picked, with hard diversity rules (one article per story, caps per
 * category and publisher in every window) and exploration slots so the feed
 * never becomes a filter bubble. Each pick carries a short reason for the UI.
 *
 * Swap or A/B test by implementing { rank(candidates, profile, ctx) } elsewhere.
 */
const { cosine } = require('../ingest/embedder');

const HOUR = 3600e3;

const DEFAULT_WEIGHTS = {
    pos: 0.45,
    neg: 0.25,
    fresh: 0.15,
    heat: 0.1,
    // Credibility score (src/modules/verify/score.js) as 0..1; outlet trust when unscored.
    credibility: 0.1,
    category: 0.06,
    source: 0.03,
    entity: 0.05,
    local: 0.05,
};

const DEFAULT_OPTIONS = {
    freshHalfLifeH: 12,
    lambda: 0.75, // MMR: 1 = pure score, 0 = pure diversity
    window: 10, // diversity caps apply within every run of this many slots
    maxPerCategory: 4,
    maxPerSource: 3,
    exploreEvery: 10, // every 10th slot is exploration (≈10%)
    // Fallback mapping of cosine onto −1..1 when rank() can't calibrate (tiny sets).
    // rank() normally calibrates per request: profile vectors are centroids, which
    // sit close to *all* news (unrelated median ~0.77, liked topics ~0.82–0.87 on
    // real data), so a fixed baseline would call everything "similar".
    cosBaseline: 0.55,
    cosSpan: 0.3,
};

/**
 * Per-request calibration: the median cosine among candidates becomes 0 and the
 * 90th percentile becomes 1, so "like this profile" means "more than typical news".
 * @returns {{baseline:number, span:number}|null}
 */
function calibrate(vec, candidates) {
    if (!vec?.length) return null;
    const cos = candidates.filter((c) => c.embedding?.length === vec.length).map((c) => cosine(vec, c.embedding)).sort((a, b) => a - b);
    if (cos.length < 20) return null;
    const at = (f) => cos[Math.floor(f * (cos.length - 1))];
    // Unrelated news spans only ~0.05 of cosine (p10–p90 0.74–0.79 on real data),
    // so floor the span or tiny differences would look like strong interest.
    return { baseline: at(0.5), span: Math.max(0.05, at(0.9) - at(0.5)) };
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const kvGet = (arr, key) => arr?.find?.((x) => x.k === key)?.v || 0;

/** Similarity of an article to a profile vector, mapped to −1..1. 0 when unknown. */
function likeness(vec, emb, o = DEFAULT_OPTIONS, norm = null) {
    if (!vec?.length || !emb?.length || vec.length !== emb.length) return 0;
    const baseline = norm?.baseline ?? o.cosBaseline;
    const span = norm?.span ?? o.cosSpan;
    return clamp((cosine(vec, emb) - baseline) / span, -1, 1);
}

/**
 * @param {object} c  candidate: { embedding?, publishedAt, trust?, category?, sourceName?, entities?, state?, story? }
 * @param {object} profile  { posVec?, negVec?, categoryAff?, sourceAff?, entityAff?, prefs? }
 * @returns {{score:number, parts:object}}
 */
function scoreCandidate(c, profile, { now = new Date(), weights = DEFAULT_WEIGHTS, options = DEFAULT_OPTIONS, norms = {} } = {}) {
    const ageH = Math.max(0, (now - new Date(c.publishedAt)) / HOUR);
    const entityAff = (c.entities || []).reduce((s, e) => s + kvGet(profile.entityAff, e.name), 0);
    const story = c.story;
    const parts = {
        pos: likeness(profile.posVec, c.embedding, options, norms.pos),
        neg: likeness(profile.negVec, c.embedding, options, norms.neg),
        fresh: 0.5 ** (ageH / options.freshHalfLifeH),
        heat: story ? Math.min(1, (story.sourceCount - 1) / 5) * 0.5 ** (Math.max(0, (now - new Date(story.lastSeen)) / HOUR) / 24) : 0,
        credibility: c.credibility?.score !== undefined ? c.credibility.score / 100 : (c.trust ?? 0.7),
        category: Math.tanh(kvGet(profile.categoryAff, c.category) / 5),
        source: Math.tanh(kvGet(profile.sourceAff, c.sourceName) / 5),
        entity: Math.tanh(entityAff / 5),
        local: profile.prefs?.state && c.state === profile.prefs.state ? 1 : 0,
    };
    const score = weights.pos * parts.pos
        - weights.neg * Math.max(0, parts.neg)
        + weights.fresh * parts.fresh
        + weights.heat * parts.heat
        + weights.credibility * parts.credibility
        + weights.category * parts.category
        + weights.source * parts.source
        + weights.entity * parts.entity
        + weights.local * parts.local;
    return { score, parts };
}

const STATE_NAMES = () => require('../ingest/classifier').INDIAN_STATES;
const titleCase = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/**
 * Why this article is in the feed: the strongest explainable signal.
 * @returns {{type:string, label:string|null, text:string}}
 */
function explain(c, parts, profile) {
    if (c.explore) return { type: 'explore', label: null, text: 'Something different' };
    const topEntity = (c.entities || [])
        .map((e) => ({ name: e.name, v: kvGet(profile.entityAff, e.name) }))
        .sort((a, b) => b.v - a.v)[0];
    const options = [
        // Specific reasons beat generic ones: a followed entity outranks "similar".
        { type: 'entity', w: parts.entity >= 0.25 ? parts.entity + 0.5 : 0, label: topEntity?.name, text: `Because you follow ${topEntity?.name}` },
        { type: 'local', w: parts.local ? 0.5 : 0, label: c.state, text: `In ${STATE_NAMES()[c.state] || c.state}` },
        { type: 'trending', w: parts.heat >= 0.4 ? parts.heat : 0, label: String(c.story?.sourceCount || ''), text: `Trending · ${c.story?.sourceCount} sources` },
        { type: 'similar', w: parts.pos >= 0.8 ? parts.pos * 0.9 : 0, label: 'similar', text: 'Similar to stories you read' },
        { type: 'topic', w: parts.category >= 0.3 ? parts.category * 0.8 : 0, label: c.category, text: `More ${c.category}` },
        { type: 'source', w: parts.source >= 0.4 ? parts.source * 0.6 : 0, label: c.sourceName, text: `From ${c.sourceName}` },
    ].filter((o) => o.w > 0 && o.label);
    const best = options.sort((a, b) => b.w - a.w)[0];
    if (best) return { type: best.type, label: best.label, text: best.text };
    return { type: 'latest', label: null, text: c.category ? `Latest in ${titleCase(c.category)}` : 'Latest' };
}

/** Deterministic 0..1 hash so exploration is stable for a user within an hour. */
function seededRandom(seed) {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        h ^= seed.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 100000) / 100000;
}

/**
 * Greedy MMR selection with hard diversity rules and exploration slots.
 * @param {object[]} scored  candidates with .score (and .embedding/.storyId/.category/.sourceName)
 * @param {object} o
 * @param {number} o.k  how many to pick
 * @param {string} [o.seed]  for exploration picks
 */
function mmrSelect(scored, { k, seed = '', options = DEFAULT_OPTIONS } = {}) {
    const pool = [...scored].sort((a, b) => b.score - a.score);
    const picked = [];
    const usedStories = new Set();

    const inWindow = (key, value) => picked.slice(-(options.window - 1)).filter((p) => p[key] === value).length;
    const allowed = (c) => (!c.storyId || !usedStories.has(String(c.storyId)))
        && (!c.category || inWindow('category', c.category) < options.maxPerCategory)
        && (!c.sourceName || inWindow('sourceName', c.sourceName) < options.maxPerSource);

    while (picked.length < k && pool.length) {
        const slot = picked.length + 1;
        const exploring = options.exploreEvery && slot % options.exploreEvery === 0;
        let bestIdx = -1;
        let best = -Infinity;
        for (let i = 0; i < pool.length; i++) {
            const c = pool[i];
            if (!allowed(c)) continue;
            let value;
            if (exploring) {
                // Prefer fresh articles the user has no stated affinity for, in a stable random order.
                value = seededRandom(`${seed}:${c._id}`) + (c.parts?.category > 0.2 ? -1 : 0);
            } else {
                const maxSim = picked.reduce((m, p) => (p.embedding && c.embedding ? Math.max(m, cosine(p.embedding, c.embedding)) : m), 0);
                value = options.lambda * c.score - (1 - options.lambda) * maxSim;
            }
            if (value > best) {
                best = value;
                bestIdx = i;
            }
        }
        if (bestIdx === -1) break; // every remaining candidate breaks a rule
        const [chosen] = pool.splice(bestIdx, 1);
        if (exploring) chosen.explore = true;
        if (chosen.storyId) usedStories.add(String(chosen.storyId));
        picked.push(chosen);
    }
    return picked;
}

/**
 * Rank candidates for a profile.
 * @returns {object[]} picked candidates with .score, .parts, .reason
 */
function rank(candidates, profile, { now = new Date(), k = 100, seed = '', weights, options } = {}) {
    // Calibrate on an unbiased sample of current news: the "fresh" pool (latest
    // articles in the user's languages), not the vector-search pool, which is by
    // construction close to posVec.
    const fresh = candidates.filter((c) => c.pools?.includes('fresh'));
    const reference = fresh.length >= 20 ? fresh : candidates;
    const norms = { pos: calibrate(profile.posVec, reference), neg: calibrate(profile.negVec, reference) };
    const scored = candidates.map((c) => {
        const { score, parts } = scoreCandidate(c, profile, { now, weights, options, norms });
        return { ...c, score, parts };
    });
    return mmrSelect(scored, { k, seed, options }).map((c) => ({ ...c, reason: explain(c, c.parts, profile) }));
}

module.exports = { rank, scoreCandidate, mmrSelect, explain, likeness, calibrate, seededRandom, DEFAULT_WEIGHTS, DEFAULT_OPTIONS };

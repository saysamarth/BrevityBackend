/**
 * Turns interaction events into an interest profile, incrementally.
 *
 * applyEvents() is pure (profile + events + articles → new profile fields), so the
 * maths is unit-tested without a database; recordEvents() does the I/O.
 */
const mongoose = require('mongoose');
const { normalize } = require('../ingest/embedder');
const { eventWeight } = require('./weights');

const DAY = 864e5;
const AFF_HALF_LIFE_DAYS = 30;
const AFF_LIMIT = 10; // affinities are clamped to ±AFF_LIMIT
const SEEN_CAP = 500;
const CAPS = { categoryAff: 40, sourceAff: 80, entityAff: 150 };
const EVENT_TTL_DAYS = 90;
const ENTITY_SHARE = 0.5; // an entity gets half the event weight

/** EMA step size for an event of weight |w|: 1 → 0.10, 2 → 0.19, 3 → 0.27. */
const emaAlpha = (w) => 1 - 0.9 ** Math.abs(w);

function emaUpdate(vec, emb, w) {
    if (!vec?.length || vec.length !== emb.length) return normalize([...emb]);
    const a = emaAlpha(w);
    return normalize(vec.map((v, i) => (1 - a) * v + a * emb[i]));
}

const toMap = (arr) => new Map((arr || []).map(({ k, v }) => [k, v]));
const clamp = (v) => Math.max(-AFF_LIMIT, Math.min(AFF_LIMIT, v));

/** Decay every affinity by elapsed time (half-life AFF_HALF_LIFE_DAYS). */
function decayAll(map, days) {
    if (days <= 0) return;
    const f = 0.5 ** (days / AFF_HALF_LIFE_DAYS);
    for (const [k, v] of map) map.set(k, v * f);
}

function toSortedKv(map, cap) {
    return [...map]
        .filter(([, v]) => Math.abs(v) >= 0.05)
        .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
        .slice(0, cap)
        .map(([k, v]) => ({ k, v: Math.round(v * 1000) / 1000 }));
}

/**
 * @param {object} profile   current profile (may be {})
 * @param {{articleId, type, dwellMs?, at:Date}[]} events
 * @param {Map<string, object>} articles  id → { embedding?, category?, sourceId?, entities? }
 * @param {Date} now
 * @returns {object} fields to $set on the profile
 */
function applyEvents(profile, events, articles, now = new Date()) {
    let posVec = profile.posVec;
    let negVec = profile.negVec;
    let posCount = profile.posCount || 0;
    let negCount = profile.negCount || 0;
    const aff = {
        categoryAff: toMap(profile.categoryAff),
        sourceAff: toMap(profile.sourceAff),
        entityAff: toMap(profile.entityAff),
    };
    const days = profile.updatedAt ? (now - new Date(profile.updatedAt)) / DAY : 0;
    Object.values(aff).forEach((m) => decayAll(m, days));

    const hiddenSources = new Set(profile.hiddenSources || []);
    const mutedCategories = new Set(profile.mutedCategories || []);
    const seen = new Map((profile.seen || []).map((s) => [String(s.id), s.at]));

    const sorted = [...events].sort((a, b) => new Date(a.at) - new Date(b.at));
    for (const ev of sorted) {
        const art = articles.get(String(ev.articleId));
        if (!art) continue;
        seen.delete(String(ev.articleId));
        seen.set(String(ev.articleId), ev.at);

        if (ev.type === 'hide_source' && art.sourceName) hiddenSources.add(art.sourceName);
        if (ev.type === 'not_interested' && art.category) mutedCategories.add(art.category);

        const w = eventWeight(ev);
        if (!w) continue;
        if (art.embedding?.length) {
            if (w > 0) {
                posVec = emaUpdate(posVec, art.embedding, w);
                posCount++;
            } else {
                negVec = emaUpdate(negVec, art.embedding, w);
                negCount++;
            }
        }
        const bump = (map, key, by) => key && map.set(key, clamp((map.get(key) || 0) + by));
        bump(aff.categoryAff, art.category, w);
        bump(aff.sourceAff, art.sourceName, w);
        for (const e of art.entities || []) bump(aff.entityAff, e.name, w * ENTITY_SHARE);
    }

    const seenList = [...seen].map(([id, at]) => ({ id: new mongoose.Types.ObjectId(id), at }))
        .sort((a, b) => new Date(b.at) - new Date(a.at))
        .slice(0, SEEN_CAP);

    const out = {
        posCount,
        negCount,
        categoryAff: toSortedKv(aff.categoryAff, CAPS.categoryAff),
        sourceAff: toSortedKv(aff.sourceAff, CAPS.sourceAff),
        entityAff: toSortedKv(aff.entityAff, CAPS.entityAff),
        hiddenSources: [...hiddenSources],
        mutedCategories: [...mutedCategories],
        seen: seenList,
        updatedAt: now,
    };
    if (posVec) out.posVec = posVec;
    if (negVec) out.negVec = negVec;
    return out;
}

/**
 * Validate raw events from a client. Returns { valid, errors }.
 * Each event: { articleId? | url?, type, dwellMs?, at? }
 */
function validateEvents(raw, { now = new Date(), maxBatch = 100 } = {}) {
    const { EVENT_TYPES } = require('./weights');
    const errors = [];
    if (!Array.isArray(raw)) return { valid: [], errors: ['events must be an array'] };
    if (raw.length > maxBatch) return { valid: [], errors: [`at most ${maxBatch} events per request`] };
    const valid = [];
    raw.forEach((e, i) => {
        const at = e?.at ? new Date(e.at) : now;
        if (!EVENT_TYPES.includes(e?.type)) return errors.push(`events[${i}]: unknown type`);
        const hasId = typeof e.articleId === 'string' && mongoose.isValidObjectId(e.articleId);
        const hasUrl = typeof e.url === 'string' && /^https?:\/\//.test(e.url);
        if (!hasId && !hasUrl) return errors.push(`events[${i}]: articleId or url required`);
        if (Number.isNaN(at.getTime()) || at > new Date(now.getTime() + 5 * 60e3) || at < new Date(now.getTime() - 7 * DAY)) {
            return errors.push(`events[${i}]: at must be within the last 7 days`);
        }
        const dwellMs = e.dwellMs === undefined ? undefined : Number(e.dwellMs);
        if (dwellMs !== undefined && !(dwellMs >= 0 && dwellMs <= 3600e3)) return errors.push(`events[${i}]: dwellMs out of range`);
        valid.push({ articleId: hasId ? e.articleId : undefined, url: hasId ? undefined : e.url, type: e.type, dwellMs, at });
    });
    return { valid, errors };
}

/**
 * Store events and update the user's profile.
 * @returns {Promise<{stored:number, unknownArticles:number}>}
 */
async function recordEvents({
    userId,
    events,
    now = new Date(),
    Article = require('../news/article.model'),
    Event = require('./event.model'),
    Profile = require('./profile.model'),
}) {
    if (!events.length) return { stored: 0, unknownArticles: 0 };
    const ids = events.filter((e) => e.articleId).map((e) => e.articleId);
    const urls = events.filter((e) => !e.articleId && e.url).map((e) => e.url);
    const docs = await Article.find({ $or: [{ _id: { $in: ids } }, { url: { $in: urls } }] })
        .select('+embedding _id url category sourceName sourceId entities')
        .lean();
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    const byUrl = new Map(docs.map((d) => [d.url, d]));

    const resolved = events
        .map((e) => {
            const art = e.articleId ? byId.get(String(e.articleId)) : byUrl.get(e.url);
            return art && { ...e, articleId: art._id };
        })
        .filter(Boolean);
    if (!resolved.length) return { stored: 0, unknownArticles: events.length };

    await Event.insertMany(resolved.map((e) => ({
        userId,
        articleId: e.articleId,
        type: e.type,
        dwellMs: e.dwellMs,
        weight: eventWeight(e),
        at: e.at,
        expiresAt: new Date(now.getTime() + EVENT_TTL_DAYS * DAY),
    })), { ordered: false });

    const profile = (await Profile.findById(userId).select('+posVec +negVec').lean()) || {};
    const update = applyEvents(profile, resolved, byId, now);
    await Profile.updateOne({ _id: userId }, { $set: update }, { upsert: true });
    return { stored: resolved.length, unknownArticles: events.length - resolved.length };
}

/** Fire-and-forget helper for controllers (likes, bookmarks): never throws. */
function trackServerEvent(userId, articleId, type) {
    return recordEvents({ userId, events: [{ articleId, type, at: new Date() }] }).catch((error) => {
        console.error('trackServerEvent failed:', error.message);
    });
}

module.exports = { applyEvents, validateEvents, recordEvents, trackServerEvent, emaAlpha, SEEN_CAP };

/**
 * User preferences (onboarding + settings) and cold-start seeding.
 *
 * A brand-new user has no signals, so choosing topics seeds the profile:
 *   - categoryAff gets +2 for each chosen topic (never lowers a learned value);
 *   - posVec, if the user has no positive signals yet, starts as the centroid of
 *     recent embedded articles in those topics (no LLM call, no quota).
 */
const { normalize } = require('../ingest/embedder');
const { CATEGORIES, INDIAN_STATES } = require('../ingest/classifier');
const { loadSourceConfigs } = require('../../providers/sources');

const LANGUAGE_NAMES = {
    en: ['English', 'English'], hi: ['Hindi', 'हिन्दी'], bn: ['Bengali', 'বাংলা'], mr: ['Marathi', 'मराठी'],
    ta: ['Tamil', 'தமிழ்'], te: ['Telugu', 'తెలుగు'], kn: ['Kannada', 'ಕನ್ನಡ'], ml: ['Malayalam', 'മലയാളം'],
    gu: ['Gujarati', 'ગુજરાતી'], pa: ['Punjabi', 'ਪੰਜਾਬੀ'], or: ['Odia', 'ଓଡ଼ିଆ'], ur: ['Urdu', 'اردو'],
};
const TOPICS = CATEGORIES.filter((c) => c !== 'other');
const SEED_AFFINITY = 2;
const SEED_PER_TOPIC = 30;
const HOUR = 3600e3;

/** Options for the onboarding/settings UI, derived from config so they never drift. */
function preferenceOptions(configs = loadSourceConfigs()) {
    const enabled = configs.filter((c) => c.enabled !== false);
    const langs = [...new Set(enabled.map((c) => c.lang))];
    return {
        langs: langs.map((code) => ({ code, name: LANGUAGE_NAMES[code]?.[0] || code, nativeName: LANGUAGE_NAMES[code]?.[1] || code })),
        states: Object.entries(INDIAN_STATES).map(([code, name]) => ({ code, name })).sort((a, b) => a.name.localeCompare(b.name)),
        topics: TOPICS,
        sources: [...new Set(enabled.map((c) => c.name))].sort(),
    };
}

/** Validate a partial preferences update. Throws {status:400}. Returns the $set-able subset. */
function validatePreferences(body = {}, options = preferenceOptions()) {
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    const out = {};
    const langCodes = options.langs.map((l) => l.code);
    if (body.langs !== undefined) {
        if (!Array.isArray(body.langs) || !body.langs.length || body.langs.length > 6) throw bad('langs must be 1-6 language codes');
        const langs = [...new Set(body.langs.map((l) => String(l).toLowerCase()))];
        const unknown = langs.filter((l) => !langCodes.includes(l));
        if (unknown.length) throw bad(`Unsupported langs: ${unknown.join(', ')}`);
        out.langs = langs;
    }
    if (body.state !== undefined) {
        if (body.state !== null && !INDIAN_STATES[String(body.state).toUpperCase()]) throw bad('state must be an ISO 3166-2:IN code like IN-MH, or null');
        out.state = body.state === null ? null : String(body.state).toUpperCase();
    }
    for (const key of ['topics', 'mutedCategories']) {
        if (body[key] === undefined) continue;
        if (!Array.isArray(body[key]) || body[key].length > TOPICS.length) throw bad(`${key} must be an array of topics`);
        const vals = [...new Set(body[key].map((t) => String(t).toLowerCase()))];
        const unknown = vals.filter((t) => !TOPICS.includes(t));
        if (unknown.length) throw bad(`Unknown ${key}: ${unknown.join(', ')}`);
        out[key] = vals;
    }
    if (body.hiddenSources !== undefined) {
        if (!Array.isArray(body.hiddenSources) || body.hiddenSources.length > 50) throw bad('hiddenSources must be an array of up to 50 publisher names');
        out.hiddenSources = [...new Set(body.hiddenSources.map((s) => String(s).trim()).filter(Boolean))];
    }
    if (!Object.keys(out).length) throw bad('Nothing to update');
    return out;
}

/** Centroid of recent embedded articles in the given topics, or null. */
async function topicCentroid(topics, { Article, langs, now = new Date() }) {
    const filter = { category: { $in: topics }, embedding: { $exists: true }, publishedAt: { $gte: new Date(now.getTime() - 72 * HOUR) } };
    if (langs?.length) filter.lang = { $in: langs };
    const docs = await Article.find(filter).sort({ publishedAt: -1 }).limit(SEED_PER_TOPIC * topics.length).select('+embedding').lean();
    const vecs = docs.map((d) => d.embedding).filter((v) => v?.length);
    if (!vecs.length) return null;
    const sum = new Array(vecs[0].length).fill(0);
    for (const v of vecs) for (let i = 0; i < v.length; i++) sum[i] += v[i];
    return normalize(sum);
}

/** Merge chosen topics into category affinities without lowering learned values. */
function seedAffinities(categoryAff = [], topics = []) {
    const map = new Map(categoryAff.map(({ k, v }) => [k, v]));
    for (const t of topics) map.set(t, Math.max(map.get(t) || 0, SEED_AFFINITY));
    return [...map].map(([k, v]) => ({ k, v }));
}

/**
 * Apply a validated update to the profile (upsert). Returns the public view.
 */
async function updatePreferences({ userId, update, now = new Date(), Profile = require('./profile.model'), Article = require('../news/article.model') }) {
    const profile = (await Profile.findById(userId).lean()) || {};
    const $set = { updatedAt: now, 'prefs.onboardedAt': profile.prefs?.onboardedAt || now };
    for (const key of ['langs', 'state', 'topics']) if (update[key] !== undefined) $set[`prefs.${key}`] = update[key];
    if (update.mutedCategories) $set.mutedCategories = update.mutedCategories;
    if (update.hiddenSources) $set.hiddenSources = update.hiddenSources;

    if (update.topics?.length) {
        $set.categoryAff = seedAffinities(profile.categoryAff, update.topics);
        if (!profile.posCount) {
            const centroid = await topicCentroid(update.topics, { Article, langs: update.langs || profile.prefs?.langs, now });
            if (centroid) $set.posVec = centroid;
        }
    }
    await Profile.updateOne({ _id: userId }, { $set }, { upsert: true });
    return getPreferences({ userId, Profile });
}

async function getPreferences({ userId, Profile = require('./profile.model') }) {
    const p = (await Profile.findById(userId).select('prefs hiddenSources mutedCategories posCount').lean()) || {};
    return {
        langs: p.prefs?.langs || [],
        state: p.prefs?.state || null,
        topics: p.prefs?.topics || [],
        hiddenSources: p.hiddenSources || [],
        mutedCategories: p.mutedCategories || [],
        onboarded: Boolean(p.prefs?.onboardedAt),
    };
}

module.exports = { preferenceOptions, validatePreferences, updatePreferences, getPreferences, seedAffinities, topicCentroid, TOPICS };

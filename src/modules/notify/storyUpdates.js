/**
 * Story updates: when a story the user engaged with (bookmarked, shared or
 * chatted about in the last 7 days) gets new coverage published after that,
 * push the newest article. At most one update per story per user per day.
 */
const { sendToUser, tally } = require('./notify.service');
const gate = require('../verify/gate');
const { withDefaults, localDay } = require('./settings');
const { userLangs, cardFor } = require('./breaking');

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const FOLLOW_TYPES = ['bookmark', 'share', 'chat'];
const CARD_FIELDS = '_id title description url urlToImage sourceName lang trust publishedAt storyId';

const TEXT = {
    en: { title: (t) => `Update: ${t}`, body: (src) => `${src} · new on a story you followed` },
    hi: { title: (t) => `अपडेट: ${t}`, body: (src) => `${src} · आपकी फ़ॉलो की गई खबर पर नया` },
};

function readStoryUpdateConfig(env = process.env) {
    const n = (k, d) => (Number.isFinite(Number(env[k])) && env[k] ? Number(env[k]) : d);
    return { lookbackHours: n('STORY_UPDATE_LOOKBACK_HOURS', 3), followDays: n('STORY_UPDATE_FOLLOW_DAYS', 7), perRun: n('STORY_UPDATE_PER_RUN', 200) };
}

function clip(text, n) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

function updatePayload(card, lang) {
    const t = TEXT[lang] || TEXT.en;
    return {
        title: clip(t.title(card.title), 120),
        body: t.body(card.sourceName),
        image: card.urlToImage || undefined,
        data: { route: 'article', articleId: String(card._id), storyId: String(card.storyId), url: card.url },
        articleId: card._id,
        storyId: card.storyId,
    };
}

/**
 * Pure planning step: which user should hear about which new article.
 * @returns {Array<{userId, storyId, articles}>} new articles per (user, story), newer than the user's last engagement
 */
function planUpdates({ fresh, members, events }) {
    const storyOfArticle = new Map(members.map((a) => [String(a._id), String(a.storyId)]));
    const followed = new Map(); // `${user}|${story}` → { at, articleIds }
    for (const e of events) {
        const storyId = storyOfArticle.get(String(e.articleId));
        if (!storyId) continue;
        const k = `${e.userId}|${storyId}`;
        const f = followed.get(k) || { userId: String(e.userId), storyId, at: new Date(0), articleIds: new Set() };
        if (new Date(e.at) > f.at) f.at = new Date(e.at);
        f.articleIds.add(String(e.articleId));
        followed.set(k, f);
    }
    const plans = [];
    for (const f of followed.values()) {
        const articles = fresh.filter(
            (a) => String(a.storyId) === f.storyId && new Date(a.publishedAt) > f.at && !f.articleIds.has(String(a._id)),
        );
        if (articles.length) plans.push({ userId: f.userId, storyId: f.storyId, articles });
    }
    return plans;
}

async function sendStoryUpdates({ now = new Date(), cfg = readStoryUpdateConfig(), pusher, m, log = () => {} }) {
    const { Article, Event, Device, Profile, Settings } = m;
    const fresh = await Article.find({ ingestedAt: { $gte: new Date(now.getTime() - cfg.lookbackHours * HOUR) }, storyId: { $ne: null }, ...gate.visibleFilter() })
        .select(CARD_FIELDS)
        .lean();
    if (!fresh.length) return { plans: 0 };
    const storyIds = [...new Set(fresh.map((a) => String(a.storyId)))];
    const members = await Article.find({ storyId: { $in: storyIds } }).select('_id storyId').lean();
    const events = await Event.find({
        articleId: { $in: members.map((a) => a._id) },
        type: { $in: FOLLOW_TYPES },
        at: { $gte: new Date(now.getTime() - cfg.followDays * DAY) },
    })
        .select('userId articleId at')
        .lean();
    const plans = planUpdates({ fresh, members, events }).slice(0, cfg.perRun);
    if (!plans.length) return { plans: 0 };

    const userIds = [...new Set(plans.map((p) => p.userId))];
    const [devices, profiles, settings] = await Promise.all([
        Device.find({ userId: { $in: userIds } }).select('userId lang').lean(),
        Profile.find({ _id: { $in: userIds } }).select('prefs hiddenSources').lean(),
        Settings.find({ _id: { $in: userIds } }).lean(),
    ]);
    const devicesOf = (u) => devices.filter((d) => String(d.userId) === u);
    const profileOf = new Map(profiles.map((p) => [String(p._id), p]));
    const settingsOf = new Map(settings.map((s) => [String(s._id), withDefaults(s)]));

    const results = [];
    for (const plan of plans) {
        const profile = profileOf.get(plan.userId);
        const langs = userLangs(profile, devicesOf(plan.userId));
        const visible = plan.articles.filter((a) => !profile?.hiddenSources?.includes(a.sourceName));
        // Newest first, then the usual card preferences.
        const newest = [...visible].sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
        const card = cardFor(newest.slice(0, 5), langs);
        if (!card) {
            results.push({ status: 'other_language' });
            continue;
        }
        const s = settingsOf.get(plan.userId) || withDefaults(null);
        results.push(await sendToUser({
            userId: plan.userId,
            type: 'story_update',
            key: `${plan.storyId}:${localDay(s, now)}`,
            ...updatePayload(card, langs[0]),
            now, pusher, m, settings: s,
        }));
    }
    const out = { plans: plans.length, results: tally(results) };
    log(`story updates: ${JSON.stringify(out)}`);
    return out;
}

module.exports = { sendStoryUpdates, planUpdates, updatePayload, readStoryUpdateConfig, FOLLOW_TYPES };

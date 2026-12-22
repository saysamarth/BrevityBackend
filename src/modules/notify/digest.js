/**
 * Daily briefing: once per local day, at the hour the user chose, a push with
 * the top stories in their languages. Cheap on purpose: built from trending
 * stories (no per-user vector search), nudged by the user's topic affinities.
 * Tapping it opens For You.
 */
const { sendToUser, tally } = require('./notify.service');
const gate = require('../verify/gate');
const { withDefaults, localHour, localDay } = require('./settings');
const { trendScore } = require('../stories/story.controller');
const { userLangs, cardFor } = require('./breaking');

const HOUR = 3600e3;
const CARD_FIELDS = '_id title url urlToImage sourceName lang trust publishedAt category storyId';
const ITEMS = 5;
// Scheduled runs can be late, so the briefing may go out up to this many hours after the chosen hour.
const WINDOW_HOURS = 3;

const TEXT = {
    en: { title: (n) => `Your briefing: ${n} top stories` },
    hi: { title: (n) => `आपकी ब्रीफ़िंग: ${n} बड़ी खबरें` },
};

function readDigestConfig(env = process.env) {
    const n = Number(env.DIGEST_PER_RUN);
    return { perRun: Number.isFinite(n) && n > 0 ? n : 300 };
}

/** Is it digest time for this user (inside the window after their chosen hour)? */
function isDigestTime(settings, now) {
    const h = localHour(settings, now);
    const d = (h - settings.digestHour + 24) % 24;
    return d < WINDOW_HOURS;
}

/** Score stories for one user: trend, boosted by topic affinity, minus muted topics/hidden sources. */
function pickForUser({ stories, membersByStory, profile, langs, now, n = ITEMS }) {
    const aff = new Map((profile?.categoryAff || []).map((x) => [x.k, x.v]));
    const muted = new Set(profile?.mutedCategories || []);
    const hidden = new Set(profile?.hiddenSources || []);
    const picked = [];
    for (const s of stories) {
        if (s.category && muted.has(s.category)) continue;
        // The digest is our pick of the day: only well-supported stories once enforcement is on.
        if (!gate.pushWorthy(s, { minScore: 60 })) continue;
        const members = (membersByStory.get(String(s._id)) || []).filter((a) => !hidden.has(a.sourceName));
        const card = cardFor(members, langs);
        if (!card) continue;
        const boost = 1 + 0.15 * Math.max(-3, Math.min(5, aff.get(s.category) || 0));
        picked.push({ score: trendScore(s, now) * boost, card });
    }
    return picked.sort((a, b) => b.score - a.score).slice(0, n).map((p) => p.card);
}

function digestPayload(cards, lang) {
    const t = TEXT[lang] || TEXT.en;
    return {
        title: t.title(cards.length),
        body: cards.slice(0, 3).map((c) => `• ${c.title}`).join('\n').slice(0, 400),
        image: cards.find((c) => c.urlToImage)?.urlToImage,
        data: { route: 'for_you' },
    };
}

async function sendDigests({ now = new Date(), cfg = readDigestConfig(), pusher, m, log = () => {} }) {
    const { Story, Article, Device, Profile, Settings } = m;
    const devices = await Device.find({}).select('userId lang').lean();
    if (!devices.length) return { users: 0 };
    const byUser = new Map();
    for (const d of devices) {
        const k = String(d.userId);
        if (!byUser.has(k)) byUser.set(k, []);
        byUser.get(k).push(d);
    }
    const userIds = [...byUser.keys()];
    const settingsOf = new Map((await Settings.find({ _id: { $in: userIds } }).lean()).map((s) => [String(s._id), withDefaults(s)]));
    const due = userIds.filter((u) => {
        const s = settingsOf.get(u) || withDefaults(null);
        return s.digest && isDigestTime(s, now);
    }).slice(0, cfg.perRun);
    if (!due.length) return { users: 0 };

    const stories = await Story.find({ lastSeen: { $gte: new Date(now.getTime() - 24 * HOUR) }, sourceCount: { $gte: 2 } })
        .sort({ sourceCount: -1, lastSeen: -1 })
        .limit(100)
        .lean();
    const members = await Article.find({ storyId: { $in: stories.map((s) => s._id) } }).select(CARD_FIELDS).lean();
    const membersByStory = new Map();
    for (const a of members) {
        const k = String(a.storyId);
        if (!membersByStory.has(k)) membersByStory.set(k, []);
        membersByStory.get(k).push(a);
    }
    const profileOf = new Map(
        (await Profile.find({ _id: { $in: due } }).select('prefs categoryAff mutedCategories hiddenSources').lean()).map((p) => [String(p._id), p]),
    );

    const results = [];
    for (const userId of due) {
        const settings = settingsOf.get(userId) || withDefaults(null);
        const profile = profileOf.get(userId);
        const langs = userLangs(profile, byUser.get(userId));
        const cards = pickForUser({ stories, membersByStory, profile, langs, now });
        if (cards.length < 3) {
            results.push({ status: 'too_few_stories' });
            continue;
        }
        results.push(await sendToUser({
            userId, type: 'digest', key: localDay(settings, now), ...digestPayload(cards, langs[0]), now, pusher, m, settings,
            ignoreQuietHours: true, // the user picked this hour themselves
        }));
    }
    const out = { users: due.length, results: tally(results) };
    log(`digest: ${JSON.stringify(out)}`);
    return out;
}

module.exports = { sendDigests, isDigestTime, pickForUser, digestPayload, readDigestConfig };

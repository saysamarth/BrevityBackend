/**
 * Breaking news: a fresh story that many publishers picked up quickly is
 * pushed to everyone who reads its language, once per story.
 *
 * With ~25 publishers, "5 different outlets within 6 hours" is rare and
 * newsworthy. Thresholds are env-tunable; calibrate once clustering has run
 * in production for a few days (see the overnight notes).
 */
const { sendToUser, tally } = require('./notify.service');
const gate = require('../verify/gate');
const { withDefaults } = require('./settings');

const HOUR = 3600e3;
const CARD_FIELDS = '_id title description url urlToImage sourceName lang trust publishedAt category storyId';

function readBreakingConfig(env = process.env) {
    const num = (k, d) => (Number.isFinite(Number(env[k])) && env[k] !== '' && env[k] !== undefined ? Number(env[k]) : d);
    return {
        minSources: num('BREAKING_MIN_SOURCES', 5),
        minVelocity: num('BREAKING_MIN_VELOCITY', 0.8), // distinct publishers per hour over the last 6 h
        maxAgeHours: num('BREAKING_MAX_AGE_HOURS', 8), // story must be new, not an old one revived
        perDay: num('BREAKING_PER_DAY', 3), // across all users
        perRun: num('BREAKING_PER_RUN', 1),
        minCredibility: num('BREAKING_MIN_CREDIBILITY', 70),
    };
}

function isBreaking(story, cfg, now = new Date()) {
    return (
        !story.breakingAt &&
        // Never push unconfirmed news during a crisis: needs a credible score and two
        // independent voices (or an official source) once enforcement is on.
        gate.pushWorthy(story, { minScore: cfg.minCredibility }) &&
        (story.sourceCount || 0) >= cfg.minSources &&
        (story.velocity || 0) >= cfg.minVelocity &&
        story.firstSeen && now - new Date(story.firstSeen) <= cfg.maxAgeHours * HOUR
    );
}

/** Languages a user reads: chosen ones, else the phone's UI language plus English. */
function userLangs(profile, devices) {
    const chosen = profile?.prefs?.langs;
    if (chosen?.length) return chosen;
    const fromDevice = devices.map((d) => d.lang).filter(Boolean);
    return [...new Set([...fromDevice, 'en'])];
}

/** Best article of the story in one of `langs` (order = preference), or null. */
function cardFor(articles, langs) {
    const inLang = articles.filter((a) => langs.includes(a.lang));
    if (!inLang.length) return null;
    const rank = (a) => [langs.indexOf(a.lang), a.urlToImage ? 0 : 1, -(a.trust || 0), -new Date(a.publishedAt || 0).getTime()];
    return [...inLang].sort((x, y) => {
        const a = rank(x);
        const b = rank(y);
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
        return 0;
    })[0];
}

function clip(text, n) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

/** Push content for one story card. */
function breakingPayload(story, card) {
    return {
        title: clip(card.title, 110),
        body: clip(card.description, 150) || `${story.sourceCount} outlets are reporting this`,
        image: card.urlToImage || undefined,
        data: { route: 'article', articleId: String(card._id), storyId: String(story._id), url: card.url },
        articleId: card._id,
        storyId: story._id,
    };
}

/**
 * Find at most cfg.perRun breaking stories, claim each atomically (so two
 * overlapping runs can't both send it), and push to every eligible user.
 */
async function sendBreaking({ now = new Date(), cfg = readBreakingConfig(), pusher, m, log = () => {} }) {
    const { Story, Article, Device, Profile, Settings } = m;
    const sentToday = await Story.countDocuments({ breakingAt: { $gte: new Date(now.getTime() - 24 * HOUR) } });
    if (sentToday >= cfg.perDay) return { stories: 0, reason: 'daily cap' };

    const candidates = await Story.find({
        breakingAt: null,
        sourceCount: { $gte: cfg.minSources },
        velocity: { $gte: cfg.minVelocity },
        firstSeen: { $gte: new Date(now.getTime() - cfg.maxAgeHours * HOUR) },
    })
        .sort({ velocity: -1, sourceCount: -1 })
        .limit(cfg.perRun)
        .lean();

    const out = { stories: 0, results: {} };
    for (const story of candidates.slice(0, Math.max(0, cfg.perDay - sentToday))) {
        if (!isBreaking(story, cfg, now)) continue;
        const claimed = await Story.findOneAndUpdate({ _id: story._id, breakingAt: null }, { $set: { breakingAt: now } });
        if (!claimed) continue;
        out.stories++;
        const articles = await Article.find({ storyId: story._id }).select(CARD_FIELDS).lean();

        const devices = await Device.find({}).select('userId lang').lean();
        const byUser = new Map();
        for (const d of devices) {
            const k = String(d.userId);
            if (!byUser.has(k)) byUser.set(k, []);
            byUser.get(k).push(d);
        }
        const userIds = [...byUser.keys()];
        const [profiles, settings] = await Promise.all([
            Profile.find({ _id: { $in: userIds } }).select('prefs mutedCategories hiddenSources').lean(),
            Settings.find({ _id: { $in: userIds } }).lean(),
        ]);
        const profileOf = new Map(profiles.map((p) => [String(p._id), p]));
        const settingsOf = new Map(settings.map((s) => [String(s._id), s]));

        const results = [];
        for (const userId of userIds) {
            const profile = profileOf.get(userId);
            if (story.category && profile?.mutedCategories?.includes(story.category)) {
                results.push({ status: 'muted' });
                continue;
            }
            const visible = articles.filter((a) => !profile?.hiddenSources?.includes(a.sourceName));
            const card = cardFor(visible, userLangs(profile, byUser.get(userId)));
            if (!card) {
                results.push({ status: 'other_language' });
                continue;
            }
            const p = breakingPayload(story, card);
            results.push(await sendToUser({
                userId, type: 'breaking', key: String(story._id), ...p, now, pusher, m,
                settings: withDefaults(settingsOf.get(userId)),
            }));
        }
        out.results[String(story._id)] = tally(results);
        log(`breaking: ${clip(story.title, 60)} → ${JSON.stringify(out.results[String(story._id)])}`);
    }
    return out;
}

module.exports = { sendBreaking, readBreakingConfig, isBreaking, userLangs, cardFor, breakingPayload };

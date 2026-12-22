/**
 * Correction notices: when a story is rated false (by a professional
 * fact-checker or the BlyFt team) after readers engaged with it, tell those
 * readers. Once per user per story, ever. Not muted by the story-updates
 * toggle or the daily cap: getting a correction to people who saw a false
 * story is the point of the whole verification pipeline. Quiet hours still
 * apply; the notice goes out on the first run after them.
 *
 * Only sent once scores are visible in the app (VERIFY_SHOW or VERIFY_ENFORCE).
 */
const { sendToUser, tally } = require('./notify.service');
const gate = require('../verify/gate');
const { withDefaults } = require('./settings');
const { userLangs } = require('./breaking');

const HOUR = 3600e3;
const DAY = 24 * HOUR;
// Signals that the reader actually took the story in (not a fast scroll past).
const SEEN_TYPES = ['like', 'share', 'bookmark', 'read_full', 'chat'];
const READ_DWELL_MS = 15000;
const VERDICT_CODES = ['review_false', 'factcheck_false'];

const TEXT = {
    en: {
        title: (t) => `Correction: ${t}`,
        body: (by) => (by ? `${by}. Tap to see how we checked.` : 'This story was rated false. Tap to see how we checked.'),
    },
    hi: {
        title: (t) => `सुधार: ${t}`,
        body: (by) => (by ? `${by}। देखें हमने कैसे जाँचा।` : 'यह खबर गलत पाई गई। देखें हमने कैसे जाँचा।'),
    },
};
// Who rated it, in the reader's language. Falls back to the stored English reason.
const BY = {
    hi: { review_false: () => 'BlyFt टीम ने गलत बताया', factcheck_false: (p) => `${p} ने गलत बताया` },
};

function readCorrectionConfig(env = process.env) {
    const n = (k, d) => (Number.isFinite(Number(env[k])) && env[k] ? Number(env[k]) : d);
    return { lookbackHours: n('CORRECTION_LOOKBACK_HOURS', 48), seenDays: n('CORRECTION_SEEN_DAYS', 14), perRun: n('CORRECTION_PER_RUN', 500) };
}

function clip(text, n) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

/** The verdict reason that made the story false (reviewer first), or null. */
function verdictReason(verification) {
    const reasons = verification?.reasons || [];
    for (const code of VERDICT_CODES) {
        const r = reasons.find((x) => x.code === code);
        if (r) return r;
    }
    return null;
}

function correctionPayload({ story, article, lang }) {
    const t = TEXT[lang] || TEXT.en;
    const r = verdictReason(story.verification);
    const by = r && (BY[lang]?.[r.code]?.(r.params?.publisher) || (lang === 'en' || !TEXT[lang] ? r.text : null));
    return {
        title: clip(t.title(article.title || story.title), 120),
        body: t.body(by),
        data: { route: 'article', articleId: String(article._id), storyId: String(story._id), reason: 'correction' },
        articleId: article._id,
        storyId: story._id,
    };
}

/**
 * Pure planning: one notice per (user, story) for readers who engaged with the
 * story before it was rated false. Uses the article each reader actually saw.
 * @returns {Array<{userId, story, article}>}
 */
function planCorrections({ stories, members, events }) {
    const storyById = new Map(stories.map((s) => [String(s._id), s]));
    const articleById = new Map(members.map((a) => [String(a._id), a]));
    const plans = new Map();
    for (const e of events) {
        const article = articleById.get(String(e.articleId));
        const story = article && storyById.get(String(article.storyId));
        if (!story) continue;
        if (new Date(e.at) > new Date(story.verification.checkedAt)) continue; // saw it after the verdict: the app already shows it
        const k = `${e.userId}|${story._id}`;
        const prev = plans.get(k);
        if (!prev || new Date(e.at) > new Date(prev.at)) plans.set(k, { userId: String(e.userId), story, article, at: e.at });
    }
    return [...plans.values()].map(({ userId, story, article }) => ({ userId, story, article }));
}

async function sendCorrections({ now = new Date(), cfg = readCorrectionConfig(), pusher, m, log = () => {} }) {
    if (!gate.showing()) return { skipped: 'scores not shown' };
    const { Story, Article, Event, Device, Profile, Settings } = m;
    const stories = await Story.find({
        'verification.label': 'false',
        'verification.level': { $in: ['factcheck', 'human'] },
        'verification.checkedAt': { $gte: new Date(now.getTime() - cfg.lookbackHours * HOUR) },
    })
        .select('_id title verification')
        .lean();
    if (!stories.length) return { stories: 0 };
    const members = await Article.find({ storyId: { $in: stories.map((s) => s._id) } }).select('_id storyId title lang').lean();
    const events = await Event.find({
        articleId: { $in: members.map((a) => a._id) },
        at: { $gte: new Date(now.getTime() - cfg.seenDays * DAY) },
        $or: [{ type: { $in: SEEN_TYPES } }, { type: 'view', dwellMs: { $gte: READ_DWELL_MS } }],
    })
        .select('userId articleId at')
        .lean();
    const plans = planCorrections({ stories, members, events }).slice(0, cfg.perRun);
    if (!plans.length) return { stories: stories.length, plans: 0 };

    const userIds = [...new Set(plans.map((p) => p.userId))];
    const [devices, profiles, settings] = await Promise.all([
        Device.find({ userId: { $in: userIds } }).select('userId lang').lean(),
        Profile.find({ _id: { $in: userIds } }).select('prefs').lean(),
        Settings.find({ _id: { $in: userIds } }).lean(),
    ]);
    const profileOf = new Map(profiles.map((p) => [String(p._id), p]));
    const settingsOf = new Map(settings.map((s) => [String(s._id), withDefaults(s)]));

    const results = [];
    for (const plan of plans) {
        const langs = userLangs(profileOf.get(plan.userId), devices.filter((d) => String(d.userId) === plan.userId));
        const lang = langs.includes(plan.article.lang) ? plan.article.lang : langs[0];
        results.push(await sendToUser({
            userId: plan.userId,
            type: 'correction',
            key: String(plan.story._id),
            ...correctionPayload({ story: plan.story, article: plan.article, lang }),
            now, pusher, m, settings: settingsOf.get(plan.userId) || withDefaults(null),
        }));
    }
    const out = { stories: stories.length, plans: plans.length, results: tally(results) };
    log(`corrections: ${JSON.stringify(out)}`);
    return out;
}

module.exports = { sendCorrections, planCorrections, correctionPayload, verdictReason, readCorrectionConfig, SEEN_TYPES };

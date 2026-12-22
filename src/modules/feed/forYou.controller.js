/**
 * GET /api/feed/for-you?page=&pageSize=&refresh=1   (auth)
 *
 * Page 1 (or refresh=1, or a ranking older than 30 min) builds a fresh ranking of
 * up to 100 articles and stores it on the profile, so later pages are stable
 * while the user scrolls. Articles carry `reason` ({ type, label, text }) for
 * the "because you …" chip.
 */
const Article = require('../news/article.model');
const Story = require('../stories/story.model');
const Profile = require('../personalization/profile.model');
const { toApiArticle } = require('./feed.controller');
const { gatherCandidates } = require('./candidates');
const { rank } = require('./ranker');
const gate = require('../verify/gate');

const MAX_PAGE_SIZE = 30;
const RANKING_SIZE = 100;
const RANKING_TTL_MS = 30 * 60e3;
const FIELDS = '_id title description url urlToImage publishedAt sourceId sourceName author content lang category region state city scope entities storyId credibility';

async function buildRanking({ userId, profile, now }) {
    const langs = profile.prefs?.langs?.length ? profile.prefs.langs : ['en'];
    const candidates = await gatherCandidates({ profile, langs, now, Article, Story });
    const hour = Math.floor(now.getTime() / 3600e3);
    const ranked = rank(candidates, profile, { now, k: RANKING_SIZE, seed: `${userId}:${hour}` });
    const lastFeed = { ids: ranked.map((r) => r._id), reasons: ranked.map((r) => JSON.stringify(r.reason)), at: now };
    await Profile.updateOne({ _id: userId }, { $set: { lastFeed } }, { upsert: true });
    return { lastFeed, candidates: candidates.length };
}

async function getForYouFeed(req, res, next) {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const refresh = ['1', 'true'].includes(String(req.query.refresh || '').toLowerCase());
    const now = new Date();
    try {
        const userId = req.user._id;
        const profile = (await Profile.findById(userId).lean()) || {};
        let { lastFeed } = profile;
        let candidates;
        const stale = !lastFeed?.ids?.length || now - new Date(lastFeed.at) > RANKING_TTL_MS;
        if (page === 1 || refresh || stale) ({ lastFeed, candidates } = await buildRanking({ userId, profile, now }));

        const start = (page - 1) * pageSize;
        const pageIds = (lastFeed.ids || []).slice(start, start + pageSize).map(String);
        const reasons = (lastFeed.reasons || []).slice(start, start + pageSize).map((r) => {
            try { return JSON.parse(r); } catch { return null; }
        });
        // The ranking is cached for 30 min; drop anything rated false since.
        const docs = await Article.find({ _id: { $in: pageIds }, ...gate.visibleFilter() }).select(FIELDS).lean();
        const byId = new Map(docs.map((d) => [String(d._id), d]));
        const articles = pageIds
            .map((id, i) => byId.get(id) && { ...toApiArticle(byId.get(id)), reason: reasons[i] })
            .filter(Boolean);

        res.set('Cache-Control', 'private, no-store');
        return res.json({
            success: true,
            data: {
                articles,
                page,
                pageSize,
                hasMore: start + pageSize < (lastFeed.ids || []).length,
                personalized: Boolean(profile.posVec?.length || profile.categoryAff?.length),
                generatedAt: lastFeed.at,
                ...(candidates !== undefined ? { candidates } : {}),
            },
            timestamp: now.toISOString(),
        });
    } catch (error) {
        return next(error);
    }
}

module.exports = { getForYouFeed };

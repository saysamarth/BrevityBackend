/**
 * Story endpoints (public, edge-cacheable):
 *   GET /api/feed/trending?lang=en,hi&limit=20   widely covered stories, one card each
 *   GET /api/stories/:id                          full coverage: every outlet's article
 */
const mongoose = require('mongoose');
const Article = require('../news/article.model');
const Story = require('./story.model');
const { toApiArticle } = require('../feed/feed.controller');
const gate = require('../verify/gate');

const HOUR = 3600e3;
const LANG_RE = /^[a-z]{2,3}$/;
const FIELDS = '_id title description url urlToImage publishedAt sourceId sourceName author content lang category region state city scope entities storyId trust credibility';

/** Trending score: spread (publishers) decayed by time since the last article, plus current velocity. */
function trendScore(story, now = new Date()) {
    const hours = Math.max(0, (now - new Date(story.lastSeen)) / HOUR);
    return (story.sourceCount || 1) * 0.5 ** (hours / 12) + 2 * (story.velocity || 0);
}

function toApiStory(story, extra = {}) {
    return {
        id: String(story._id),
        title: story.title,
        category: story.category || null,
        state: story.state || null,
        sourceCount: story.sourceCount,
        articleCount: story.articleCount,
        langs: story.langs || [],
        firstSeen: story.firstSeen,
        lastSeen: story.lastSeen,
        independentSources: story.independentSources ?? null,
        ...extra,
    };
}

/** Pick the card article: preferred language, with image, most trusted, newest. */
function pickCard(articles, langs) {
    const rank = (a) => [
        langs.indexOf(a.lang) === -1 ? 99 : langs.indexOf(a.lang),
        a.urlToImage ? 0 : 1,
        -(a.trust || 0),
        -new Date(a.publishedAt).getTime(),
    ];
    return [...articles].sort((x, y) => {
        const a = rank(x);
        const b = rank(y);
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
        return 0;
    })[0];
}

function parseLangs(raw) {
    const langs = String(raw || 'en').toLowerCase().split(',').map((l) => l.trim()).filter(Boolean);
    if (!langs.length || langs.length > 10 || !langs.every((l) => LANG_RE.test(l))) {
        throw Object.assign(new Error('lang must be comma-separated ISO 639 codes, e.g. "en,hi"'), { status: 400 });
    }
    return langs;
}

async function getTrending(req, res, next) {
    let langs;
    try {
        langs = parseLangs(req.query.lang);
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
    }
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const now = new Date();
    try {
        const stories = await Story.find({ lastSeen: { $gte: new Date(now.getTime() - 24 * HOUR) }, sourceCount: { $gte: 2 } })
            .sort({ sourceCount: -1, lastSeen: -1 })
            .limit(150)
            .lean();
        const ranked = stories.filter((s) => gate.storyVisible(s)).sort((a, b) => trendScore(b, now) - trendScore(a, now));
        const members = await Article.find({ storyId: { $in: ranked.map((s) => s._id) }, lang: { $in: langs }, ...gate.visibleFilter() }).select(FIELDS).lean();
        const byStory = new Map();
        for (const a of members) {
            const k = String(a.storyId);
            if (!byStory.has(k)) byStory.set(k, []);
            byStory.get(k).push(a);
        }
        const articles = [];
        for (const s of ranked) {
            const arts = byStory.get(String(s._id));
            if (!arts?.length) continue; // no coverage in the requested languages
            const card = pickCard(arts, langs);
            if (!card.urlToImage) continue; // the app renders image cards
            articles.push({
                ...toApiArticle(card),
                story: toApiStory(s),
                reason: { type: 'trending', label: String(s.sourceCount), text: `Trending · ${s.sourceCount} sources` },
            });
            if (articles.length >= limit) break;
        }
        res.set('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=900');
        return res.json({ success: true, data: { articles, lang: langs }, timestamp: now.toISOString() });
    } catch (error) {
        return next(error);
    }
}

async function getStory(req, res, next) {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid story id' });
    try {
        const story = await Story.findById(req.params.id).lean();
        if (!story) return res.status(404).json({ success: false, message: 'Story not found' });
        const articles = await Article.find({ storyId: story._id }).select(FIELDS).sort({ trust: -1, publishedAt: 1 }).lean();
        res.set('Cache-Control', 'public, max-age=120, s-maxage=300');
        return res.json({
            success: true,
            data: {
                // Full "how we checked" detail (score, reasons, fact-checks) once VERIFY_SHOW is on.
                story: toApiStory(story, gate.showing() ? { verification: toApiVerification(story) } : {}),
                articles: articles.map(toApiArticle),
                sources: [...new Set(articles.map((a) => a.sourceName))],
            },
        });
    } catch (error) {
        return next(error);
    }
}

/** The story's verification for the app: score, reasons and the fact-checks it repeats or reports. */
function toApiVerification(story) {
    const v = story.verification;
    if (!v) return null;
    return {
        score: v.score,
        label: v.label,
        level: v.level,
        checkedAt: v.checkedAt,
        reasons: (v.reasons || []).map((r) => ({ code: r.code, text: r.text, params: r.params || {}, url: r.url || null })),
        factChecks: (story.factChecks || [])
            .filter((f) => f.relation === 'same' || f.relation === 'debunks')
            .map((f) => ({ publisher: f.publisher, verdict: f.verdict, rating: f.rating || null, claim: f.claim, url: f.url, relation: f.relation })),
        voices: story.voices || [],
    };
}

module.exports = { getTrending, getStory, trendScore, pickCard, toApiStory, toApiVerification };

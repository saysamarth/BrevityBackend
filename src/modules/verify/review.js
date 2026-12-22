/**
 * The BlyFt team's review desk.
 *
 *   queue    stories worth a human look, most urgent first: reported by readers,
 *            outlets disagreeing, or widely covered but scoring under 70%;
 *   detail   the evidence (claims, fact-checks, outlets, reader reports without
 *            reporter identity);
 *   verdict  true / misleading / false / unproven with a note and evidence link.
 *            Overrides every automated signal, settles pending reports (upheld or
 *            rejected, which feeds reporters' future weight) and rescores at once.
 */
const mongoose = require('mongoose');
const { summarizeReports } = require('./reports');
const { rescoreStory } = require('./score');
const { toApiVerification } = require('../stories/story.controller');

const HOUR = 3600e3;
const VERDICTS = ['true', 'misleading', 'false', 'unproven'];
const LOW_SCORE = 70;
const WIDE = 3; // outlets: "widely covered"

function models() {
    return {
        Story: require('../stories/story.model'),
        Article: require('../news/article.model'),
        Report: require('./report.model'),
    };
}

/** Why a story needs review, and how urgently (higher first). */
function triage(story) {
    const v = story.verification || {};
    const codes = new Set((v.reasons || []).map((r) => r.code));
    const why = [];
    let priority = 0;
    if (story.reports?.count) {
        why.push('reported');
        priority += 10 + 20 * (story.reports.weight || 0) + (story.reports.brigading ? 0 : story.reports.count);
    }
    if (codes.has('disputed')) { why.push('disputed'); priority += 15; }
    if (codes.has('unconfirmed')) { why.push('unconfirmed'); priority += 10; }
    if ((story.factChecks || []).some((f) => f.relation === 'same' && f.verdict !== 'true')) { why.push('factchecked'); priority += 5; }
    const score = v.score ?? 100;
    if ((story.sourceCount || 0) >= WIDE && score < LOW_SCORE) { why.push('wide_low'); priority += 5; }
    if (!why.length) return null;
    priority += (story.sourceCount || 1) + Math.max(0, LOW_SCORE - score) / 5;
    return { why, priority: Math.round(priority * 10) / 10 };
}

/** Stories awaiting review (not yet reviewed), most urgent first. */
async function reviewQueue({ now = new Date(), lookbackHours = 72, limit = 50, m = models() } = {}) {
    const since = new Date(now.getTime() - lookbackHours * HOUR);
    const stories = await m.Story.find({
        lastSeen: { $gte: since },
        'review.verdict': { $exists: false },
        $or: [
            { 'reports.count': { $gt: 0 } },
            { 'verification.reasons.code': { $in: ['disputed', 'unconfirmed'] } },
            { 'factChecks.relation': 'same' },
            { sourceCount: { $gte: WIDE }, 'verification.score': { $lt: LOW_SCORE } },
        ],
    })
        .sort({ lastSeen: -1 })
        .limit(500)
        .select('_id title category sourceCount lastSeen verification factChecks reports')
        .lean();
    return stories
        .map((s) => ({ s, t: triage(s) }))
        .filter((x) => x.t)
        .sort((a, b) => b.t.priority - a.t.priority)
        .slice(0, limit)
        .map(({ s, t }) => ({
            id: String(s._id),
            title: s.title,
            category: s.category || null,
            sourceCount: s.sourceCount || 1,
            lastSeen: s.lastSeen,
            score: s.verification?.score ?? null,
            label: s.verification?.label ?? null,
            reports: s.reports?.count || 0,
            why: t.why,
            priority: t.priority,
        }));
}

/** Everything a reviewer needs to judge a story. Reporter identities are never sent. */
async function reviewDetail(id, { m = models() } = {}) {
    if (!mongoose.isValidObjectId(id)) return null;
    const story = await m.Story.findById(id).lean();
    if (!story) return null;
    const [articles, reports] = await Promise.all([
        m.Article.find({ storyId: story._id }).sort({ publishedAt: 1 })
            .select('_id title description url sourceName publishedAt lang author').lean(),
        m.Report.find({ storyId: story._id }).sort({ at: -1 }).limit(100)
            .select('reason note evidenceUrl weight newAccount outcome at').lean(),
    ]);
    const idx = new Map(articles.map((a, i) => [String(a._id), i]));
    return {
        id: String(story._id),
        title: story.title,
        verification: toApiVerification(story),
        review: story.review ? { verdict: story.review.verdict, note: story.review.note || null, url: story.review.url || null, at: story.review.at } : null,
        claims: (story.claimCheck?.claims || []).map((c) => ({
            text: c.text,
            note: c.note || null,
            updated: !!c.updated,
            supports: (c.supports || []).map(String).filter((x) => idx.has(x)),
            contradicts: (c.contradicts || []).map(String).filter((x) => idx.has(x)),
        })),
        stakes: story.claimCheck?.stakes || null,
        kind: story.claimCheck?.kind || null,
        factChecks: (story.factChecks || []).map((f) => ({
            publisher: f.publisher, verdict: f.verdict, rating: f.rating || null, claim: f.claim, url: f.url, relation: f.relation,
        })),
        articles: articles.map((a) => ({
            id: String(a._id), title: a.title, description: a.description || '', url: a.url,
            source: a.sourceName, publishedAt: a.publishedAt, lang: a.lang, author: a.author || null,
        })),
        reports: {
            ...(story.reports ? { count: story.reports.count, weight: story.reports.weight, brigading: !!story.reports.brigading } : { count: 0, weight: 0, brigading: false }),
            items: reports.map((r) => ({
                reason: r.reason, note: r.note || null, evidenceUrl: r.evidenceUrl || null,
                newAccount: !!r.newAccount, outcome: r.outcome, at: r.at,
            })),
        },
    };
}

/** Validate a verdict body. `clear: true` removes an earlier verdict. */
function parseVerdict(body = {}) {
    if (body.clear === true) return { value: { clear: true } };
    if (!VERDICTS.includes(body.verdict)) return { error: `verdict must be one of: ${VERDICTS.join(', ')}` };
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
    if (body.verdict !== 'true' && !note) return { error: 'A note is required for this verdict' };
    let url;
    if (body.url) {
        try {
            const u = new URL(String(body.url).trim());
            if (!['https:', 'http:'].includes(u.protocol)) throw new Error('protocol');
            url = u.toString().slice(0, 500);
        } catch {
            return { error: 'url must be a valid link' };
        }
    }
    return { value: { verdict: body.verdict, note: note || undefined, url } };
}

/** Which way pending reports go under a verdict: did the readers have a point? */
function reportOutcome(verdict) {
    if (verdict === 'false' || verdict === 'misleading') return 'upheld';
    if (verdict === 'true') return 'rejected';
    return null; // unproven: leave pending
}

/**
 * Record a verdict (or clear it), settle reports and rescore now.
 * @returns {Promise<{status:number, body:object}>}
 */
async function setVerdict(id, { user, body, now = new Date(), m = models(), rescore = rescoreStory } = {}) {
    if (!mongoose.isValidObjectId(id)) return { status: 404, body: { success: false, message: 'Story not found' } };
    const { error, value } = parseVerdict(body);
    if (error) return { status: 400, body: { success: false, message: error } };
    const story = await m.Story.findById(id).select('_id').lean();
    if (!story) return { status: 404, body: { success: false, message: 'Story not found' } };

    if (value.clear) {
        await m.Story.updateOne({ _id: story._id }, { $unset: { review: 1 } });
    } else {
        await m.Story.updateOne({ _id: story._id }, {
            $set: { review: { verdict: value.verdict, note: value.note, url: value.url, by: user._id, at: now } },
        });
        const outcome = reportOutcome(value.verdict);
        if (outcome) {
            await m.Report.updateMany({ storyId: story._id, outcome: 'pending' }, { $set: { outcome } });
            const all = await m.Report.find({ storyId: story._id }).select('weight newAccount at outcome').lean();
            if (all.length) await m.Story.updateOne({ _id: story._id }, { $set: { reports: summarizeReports(all, { now }) } });
        }
    }
    const v = await rescore(story._id, { Article: m.Article, Story: m.Story, now });
    return {
        status: 200,
        body: { success: true, data: { verification: v ? { score: v.score, label: v.label, level: v.level } : null } },
    };
}

module.exports = { reviewQueue, reviewDetail, setVerdict, parseVerdict, reportOutcome, triage, VERDICTS };

/**
 * Reader reports ("this looks fake / misleading").
 *
 * Reports mostly route stories to the review queue; their pull on the score is
 * small and capped (config/verify.json maxReportPenalty). To resist
 * brigading, which is exactly what happens around propaganda:
 *   - one report per reader per article, at most DAILY_LIMIT per reader per day;
 *   - each report's weight is fixed when filed: new accounts (< NEW_ACCOUNT_DAYS)
 *     weigh little, readers whose past reports reviewers upheld weigh more, and
 *     those whose reports were rejected weigh less;
 *   - a burst of reports mostly from new accounts is flagged as brigading and
 *     the new accounts' reports count for nothing.
 */
const DAY = 864e5;
const HOUR = 3600e3;
const NEW_ACCOUNT_DAYS = 7;
const DAILY_LIMIT = 20;
const REASONS = ['fake', 'misleading', 'old', 'other'];
const BURST = { windowH: 1, minReports: 8, newShare: 0.6 };

/**
 * Weight of one report, 0..1.
 * @param {{accountAgeDays:number, upheld:number, rejected:number}} r
 */
function reporterWeight({ accountAgeDays, upheld = 0, rejected = 0 }) {
    const base = accountAgeDays < NEW_ACCOUNT_DAYS ? 0.2 : 0.5;
    // Laplace-smoothed share of past reports that reviewers upheld; 0.5 for newcomers -> factor 1.
    const track = (upheld + 1) / (upheld + rejected + 2);
    return Math.round(Math.min(1, base * 2 * track) * 100) / 100;
}

/**
 * Summary of a story's reports for the score.
 * @param {{weight:number, newAccount:boolean, at:Date}[]} reports
 * @returns {{count:number, weight:number, brigading:boolean, lastAt:Date|undefined}}
 */
function summarizeReports(reports, { now = new Date() } = {}) {
    if (!reports.length) return { count: 0, weight: 0, brigading: false, lastAt: undefined };
    const since = now.getTime() - BURST.windowH * HOUR;
    const recent = reports.filter((r) => new Date(r.at).getTime() >= since);
    const brigading = recent.length >= BURST.minReports
        && recent.filter((r) => r.newAccount).length / recent.length >= BURST.newShare;
    const weight = reports
        .filter((r) => r.outcome !== 'rejected' && !(brigading && r.newAccount))
        .reduce((s, r) => s + (r.weight || 0), 0);
    const lastAt = new Date(Math.max(...reports.map((r) => new Date(r.at).getTime())));
    return { count: reports.length, weight: Math.round(weight * 100) / 100, brigading, lastAt };
}

/** Validate the request body. @returns {{error?:string, value?:object}} */
function parseReport(body = {}) {
    const { articleId, reason } = body;
    if (!articleId || !/^[a-f0-9]{24}$/i.test(String(articleId))) return { error: 'articleId is required' };
    if (!REASONS.includes(reason)) return { error: `reason must be one of: ${REASONS.join(', ')}` };
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : undefined;
    let evidenceUrl;
    if (body.evidenceUrl) {
        try {
            const u = new URL(String(body.evidenceUrl).trim());
            if (u.protocol !== 'https:') return { error: 'evidenceUrl must be an https link' };
            evidenceUrl = u.toString().slice(0, 500);
        } catch {
            return { error: 'evidenceUrl must be a valid link' };
        }
    }
    return { value: { articleId: String(articleId), reason, note: note || undefined, evidenceUrl } };
}

/**
 * File a report and refresh the story's report summary.
 * @returns {Promise<{status:number, body:object}>}
 */
async function fileReport({ user, body, now = new Date(), m = models() }) {
    const { error, value } = parseReport(body);
    if (error) return { status: 400, body: { success: false, message: error } };
    const { Report, Article, Story } = m;

    const today = await Report.countDocuments({ userId: user._id, at: { $gte: new Date(now.getTime() - DAY) } });
    if (today >= DAILY_LIMIT) return { status: 429, body: { success: false, message: 'You have sent many reports today. Thank you, please try again tomorrow.' } };

    const article = await Article.findById(value.articleId).select('_id storyId').lean();
    if (!article) return { status: 404, body: { success: false, message: 'Article not found' } };

    const history = await Report.aggregate([
        { $match: { userId: user._id, outcome: { $in: ['upheld', 'rejected'] } } },
        { $group: { _id: '$outcome', n: { $sum: 1 } } },
    ]);
    const count = (o) => history.find((h) => h._id === o)?.n || 0;
    const accountAgeDays = user.createdAt ? (now - new Date(user.createdAt)) / DAY : 0;
    const weight = reporterWeight({ accountAgeDays, upheld: count('upheld'), rejected: count('rejected') });

    try {
        await Report.create({
            userId: user._id,
            articleId: article._id,
            storyId: article.storyId,
            reason: value.reason,
            note: value.note,
            evidenceUrl: value.evidenceUrl,
            weight,
            newAccount: accountAgeDays < NEW_ACCOUNT_DAYS,
            at: now,
        });
    } catch (e) {
        if (e?.code === 11000) return { status: 409, body: { success: false, message: 'You already reported this story' } };
        throw e;
    }

    if (article.storyId) {
        const all = await Report.find({ storyId: article.storyId }).select('weight newAccount at outcome').lean();
        // The ingest job's scoring step picks up the new weight (inputs hash changes).
        await Story.updateOne({ _id: article.storyId }, { $set: { reports: summarizeReports(all, { now }) } });
    }
    return { status: 201, body: { success: true, message: 'Thanks. Our team will take a look.' } };
}

function models() {
    return {
        Report: require('./report.model'),
        Article: require('../news/article.model'),
        Story: require('../stories/story.model'),
    };
}

module.exports = { fileReport, parseReport, reporterWeight, summarizeReports, REASONS, DAILY_LIMIT, NEW_ACCOUNT_DAYS };

/**
 * Credibility score: a percentage built from evidence by plain rules (weights in
 * config/verify.json). The LLM steps only supply signals (claims, which outlets
 * support or contradict them, fact-check relations); nothing here asks a model.
 *
 *   1. Start from the reporting outlet's reputation (trust 0.5..0.95 -> 50..72).
 *   2. + per extra independent voice backing the core claim, i.e. the claim the most
 *      independent voices back (owner groups and wire
 *      copies collapsed, see independence.js), capped.
 *   3. + an official source (PIB…) backing it.
 *   4. - outlets contradicting each other on a core claim (not later updates).
 *   5. - a high-stakes claim still single-sourced after some hours.
 *   5b. +/- an independent web search (grounded.js) on serious single-source claims.
 *   6. - reader reports (weighted, capped).
 *   7. Floor: AI-derived doubts alone never push a story below aiOnlyFloor, so the
 *      automation can't hide news on its own.
 *   8. Verdicts override: a professional fact-check the story repeats ("same"),
 *      then a BlyFt reviewer's verdict (strongest). False -> hidden.
 *   9. Clamp to 1..99: nothing is ever "100% true".
 *
 * Output: { score, label, level, reasons[{code, params, text, url?}] }.
 * label: high | medium | low | false | opinion. level: basic | full | factcheck | human.
 * reasons carry a code + params for the app to localise, and English text.
 */
const crypto = require('crypto');
const config = require('../../../config/verify.json');
const { independence } = require('./independence');

const HOUR = 3600e3;

let cachedOwners = null;
function defaultOwners() {
    if (!cachedOwners) cachedOwners = require('../../providers/sources').ownerMap();
    return cachedOwners;
}
const SEVERITY = { false: 3, misleading: 2, unproven: 1, true: 0 };

function prior(trust, cfg) {
    const p = cfg.prior;
    const t = Math.min(p.maxTrust, Math.max(p.minTrust, trust ?? p.defaultTrust));
    return p.atMinTrust + ((t - p.minTrust) / (p.maxTrust - p.minTrust)) * (p.atMaxTrust - p.atMinTrust);
}

function band(score, cfg) {
    if (score < cfg.hideBelow) return 'false';
    if (score >= cfg.bands.high) return 'high';
    if (score >= cfg.bands.medium) return 'medium';
    return 'low';
}

/** Apply a verdict (fact-check or reviewer) to a score. */
function applyVerdict(score, verdict, cfg) {
    const rule = cfg.verdicts[verdict];
    if (!rule) return score;
    if (rule.set !== undefined) return rule.set;
    return Math.min(score, rule.cap);
}

const reason = (code, text, params = {}, url) => ({ code, params, text, ...(url ? { url } : {}) });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * Score one story.
 * @param {object} story    Story doc: independentSources, voices, firstSeen, claimCheck, factChecks, review, reports
 * @param {object[]} members its articles: { _id, sourceId, sourceName, trust, author, title, description }
 * @param {object} [opts]   { now, owners (sourceId -> owner), cfg }
 */
function scoreStory(story, members, { now = new Date(), owners, cfg = config } = {}) {
    const reasons = [];
    const ownerMap = owners || defaultOwners();
    const ownerOpts = { owners: ownerMap };
    const ownerOf = (a) => ownerMap.get(a.sourceId);
    const check = story.claimCheck;

    // The claim the score is about: the one the most independent voices back, so a story
    // several outlets cover isn't judged on a minor claim only one of them made (a live
    // blog mixes events). Ties go to the first claim; claims with no listed supporters
    // are ignored when choosing.
    const backersOf = (claim) => {
        const ids = new Set((claim?.supports || []).map(String));
        return ids.size ? members.filter((a) => ids.has(String(a._id))) : [];
    };
    let core = check?.claims?.[0];
    let bestVoices = -1;
    for (const claim of check?.claims || []) {
        const backing = backersOf(claim);
        if (!backing.length) continue;
        const n = independence(backing, ownerOpts).independentSources;
        if (n > bestVoices) { core = claim; bestVoices = n; }
    }

    // Who backs the core claim: the outlets the claim check says support it, else every member.
    const backing = backersOf(core);
    const backers = backing.length ? backing : members;

    // 1. Reputation of the most trusted outlet backing it.
    const top = backers.reduce((best, a) => ((a.trust ?? 0) > (best?.trust ?? -1) ? a : best), null);
    let score = prior(top?.trust, cfg);
    if (top) reasons.push(reason('source', `Reported by ${top.sourceName}`, { source: top.sourceName }));

    // 2. Independent voices.
    const { independentSources, voices } = independence(backers, ownerOpts);
    const wires = voices.filter((v) => v.startsWith('wire:'));
    if (independentSources > 1) {
        score += Math.min(cfg.maxCorroboration, (independentSources - 1) * cfg.perExtraVoice);
        reasons.push(reason('independent', `${independentSources} independent outlets report this`, { count: independentSources }));
    } else {
        reasons.push(reason('single', 'Only one independent source so far', { count: 1 }));
    }
    if (wires.length && backers.length > independentSources) {
        const agency = wires[0].slice(5).toUpperCase();
        reasons.push(reason('wire', `Several outlets carry the same ${agency} report`, { agency }));
    }

    // 3. Official source.
    const official = backers.find((a) => cfg.officialOwners.includes(ownerOf(a)));
    if (official) {
        score += cfg.officialSource;
        reasons.push(reason('official', `Confirmed by an official source (${official.sourceName})`, { source: official.sourceName }));
    }

    // 4. Contradictions (later updates don't count).
    const disputed = (check?.claims || []).find((c) => c.contradicts?.length && !c.updated);
    if (disputed) {
        score += cfg.contradiction;
        reasons.push(reason('disputed', disputed.note ? `Outlets differ: ${disputed.note}` : 'Outlets report different details', { note: disputed.note || '' }));
    } else if ((check?.claims || []).some((c) => c.updated)) {
        reasons.push(reason('updated', 'Details were updated in later reports'));
    }

    // 5. Serious claim, still one source after a while.
    const ageH = story.firstSeen ? (now - new Date(story.firstSeen)) / HOUR : 0;
    const web = story.grounded?.hash && story.grounded.hash === check?.hash ? story.grounded : null;
    if (check?.stakes === 'high' && independentSources <= 1 && !official && web?.verdict !== 'supported' && ageH >= cfg.singleSourceAfterHours) {
        score += cfg.singleSourceHighStakes;
        reasons.push(reason('unconfirmed', `Serious claim with no second source after ${cfg.singleSourceAfterHours} hours`, { hours: cfg.singleSourceAfterHours }));
    }

    // 5b. Web search (grounded.js): independent sources outside our feeds back or contradict the claim.
    if (web?.verdict === 'supported') {
        score += cfg.groundedSupport ?? 0;
        reasons.push(reason('web_supported', 'Other sources on the web report this too', {}, web.sources?.[0]?.url));
    } else if (web?.verdict === 'contradicted') {
        score += cfg.groundedContradiction ?? 0;
        reasons.push(reason('web_contradicted', web.note ? `Other sources differ: ${web.note}` : 'Other sources on the web report it differently', { note: web.note || '' }, web.sources?.[0]?.url));
    }

    // 6. Reader reports (weight computed when reports are filed; 1 = fully trusted reporter).
    const reportWeight = Number(story.reports?.weight) || 0;
    if (reportWeight > 0) {
        score -= Math.min(cfg.maxReportPenalty, reportWeight * 2);
        reasons.push(reason('reports', 'Readers have reported this story', { count: story.reports?.count || 0 }));
    }

    // 7. Automation alone never pushes a story into hiding range.
    score = Math.max(cfg.aiOnlyFloor, score);
    let level = check ? 'full' : 'basic';

    // 8a. Professional fact-checks the story repeats. The most severe applies.
    const same = (story.factChecks || []).filter((f) => f.relation === 'same' && SEVERITY[f.verdict] !== undefined)
        .sort((a, b) => SEVERITY[b.verdict] - SEVERITY[a.verdict]);
    if (same.length) {
        const f = same[0];
        score = applyVerdict(score, f.verdict, cfg);
        level = 'factcheck';
        const words = { false: 'Rated false', misleading: 'Rated misleading', unproven: 'Rated unproven', true: 'Rated true' };
        reasons.unshift(reason(`factcheck_${f.verdict}`, `${words[f.verdict]} by ${f.publisher}`, { publisher: f.publisher }, f.url));
    }
    if ((story.factChecks || []).some((f) => f.relation === 'debunks')) {
        reasons.push(reason('reports_factcheck', 'This story reports on a fact-check'));
    }

    // 8b. A BlyFt reviewer's verdict overrides everything.
    if (story.review?.verdict) {
        score = applyVerdict(score, story.review.verdict, cfg);
        level = 'human';
        const words = { false: 'Rated false', misleading: 'Rated misleading', true: 'Confirmed', unproven: 'Marked unproven' };
        reasons.unshift(reason(`review_${story.review.verdict}`, `${words[story.review.verdict] || 'Reviewed'} by the BlyFt team`, {}, story.review.url));
    }

    // 9. Clamp.
    score = Math.round(Math.min(cfg.clamp[1], Math.max(cfg.clamp[0], score)));
    const opinion = check && (check.kind === 'opinion' || check.kind === 'analysis');
    return {
        score,
        label: opinion && score >= cfg.hideBelow ? 'opinion' : band(score, cfg),
        level,
        reasons,
    };
}

/** Basic score for an article that isn't in a story yet: its outlet's reputation only. */
function scoreArticle(article, { cfg = config } = {}) {
    const score = Math.round(prior(article.trust, cfg));
    return {
        score,
        label: band(score, cfg),
        level: 'basic',
        reasons: [
            reason('source', `Reported by ${article.sourceName}`, { source: article.sourceName }),
            reason('pending', 'Not yet compared with other outlets'),
        ],
    };
}

/**
 * Fingerprint of everything the score depends on, so unchanged stories are skipped.
 * The single-source timer is included as a boolean so crossing it triggers a rescore.
 */
function inputsHash(story, { now = new Date(), cfg = config } = {}) {
    const old = story.firstSeen && (now - new Date(story.firstSeen)) / HOUR >= cfg.singleSourceAfterHours;
    const parts = [
        cfg.version,
        story.updatedAt && new Date(story.updatedAt).getTime(),
        story.claimCheck?.checkedAt && new Date(story.claimCheck.checkedAt).getTime(),
        (story.factChecks || []).length,
        story.review?.at && new Date(story.review.at).getTime(),
        story.review?.verdict,
        story.reports?.weight,
        story.grounded?.at && new Date(story.grounded.at).getTime(),
        old ? 1 : 0,
    ];
    return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/** The compact copy stored on each article for feed filtering and the app. */
function credibilityOf(v, now) {
    return { score: v.score, label: v.label, level: v.level, checkedAt: now };
}

/**
 * Score recent stories whose inputs changed, copy the result onto their articles,
 * and give articles that aren't in a story yet a basic score.
 * @returns {Promise<object>} summary
 */
async function scorePending({
    Article,
    Story = require('../stories/story.model'),
    now = new Date(),
    maxStories = 2000,
    maxArticles = 2000,
    lookbackHours = 72,
    owners,
    cfg = config,
}) {
    const since = new Date(now.getTime() - lookbackHours * HOUR);
    const stories = await Story.find({ lastSeen: { $gte: since } })
        .sort({ lastSeen: -1 })
        .limit(maxStories)
        .select('_id firstSeen updatedAt claimCheck factChecks review reports grounded verification.hash')
        .lean();
    const todo = stories.map((s) => ({ s, hash: inputsHash(s, { now, cfg }) })).filter(({ s, hash }) => s.verification?.hash !== hash);

    let scored = 0;
    const labels = {};
    for (let i = 0; i < todo.length; i += 200) {
        const chunk = todo.slice(i, i + 200);
        const members = await Article.find({ storyId: { $in: chunk.map((t) => t.s._id) } })
            .select('_id storyId sourceId sourceName trust author title description')
            .lean();
        const byStory = new Map();
        for (const a of members) {
            const k = String(a.storyId);
            if (!byStory.has(k)) byStory.set(k, []);
            byStory.get(k).push(a);
        }
        const storyOps = [];
        const articleOps = [];
        for (const { s, hash } of chunk) {
            const arts = byStory.get(String(s._id));
            if (!arts?.length) continue;
            const v = scoreStory(s, arts, { now, owners, cfg });
            labels[v.label] = (labels[v.label] || 0) + 1;
            storyOps.push({ updateOne: { filter: { _id: s._id }, update: { $set: { verification: { ...v, hash, checkedAt: now, version: cfg.version } } } } });
            articleOps.push({ updateMany: { filter: { storyId: s._id }, update: { $set: { credibility: credibilityOf(v, now) } } } });
            scored++;
        }
        if (storyOps.length) await Story.bulkWrite(storyOps, { ordered: false });
        if (articleOps.length) await Article.bulkWrite(articleOps, { ordered: false });
    }

    // Articles not (yet) in a story: basic score from their outlet, so nothing waits unscored.
    const loose = await Article.find({
        origin: 'ingest',
        storyId: { $exists: false },
        credibility: { $exists: false },
        ingestedAt: { $gte: since },
    }).limit(maxArticles).select('_id sourceName trust').lean();
    if (loose.length) {
        await Article.bulkWrite(loose.map((a) => {
            const v = scoreArticle(a, { cfg });
            return { updateOne: { filter: { _id: a._id }, update: { $set: { credibility: credibilityOf(v, now) } } } };
        }), { ordered: false });
    }

    return { stories: stories.length, scored, labels, basicArticles: loose.length };
}

/**
 * Rescore one story now (after a reviewer verdict or a burst of reports) instead
 * of waiting for the next ingest run. Writes the story's verification and its
 * articles' credibility. @returns {Promise<object|null>} the verification
 */
async function rescoreStory(storyId, {
    Article = require('../news/article.model'),
    Story = require('../stories/story.model'),
    now = new Date(),
    owners,
    cfg = config,
} = {}) {
    const s = await Story.findById(storyId)
        .select('_id firstSeen updatedAt claimCheck factChecks review reports grounded independentSources voices')
        .lean();
    if (!s) return null;
    const members = await Article.find({ storyId: s._id }).select('_id storyId sourceId sourceName trust author title description').lean();
    if (!members.length) return null;
    const v = { ...scoreStory(s, members, { now, owners, cfg }), hash: inputsHash(s, { now, cfg }), checkedAt: now, version: cfg.version };
    await Story.updateOne({ _id: s._id }, { $set: { verification: v } });
    await Article.updateMany({ storyId: s._id }, { $set: { credibility: credibilityOf(v, now) } });
    return v;
}

module.exports = { scoreStory, scoreArticle, scorePending, rescoreStory, inputsHash, applyVerdict, credibilityOf, config };

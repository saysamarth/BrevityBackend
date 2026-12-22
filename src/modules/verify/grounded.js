/**
 * Search-grounded check for the riskiest stories: a serious claim (claimCheck
 * stakes 'high') still carried by one independent source some hours after it
 * appeared. Asks the SearchProvider whether independent sources on the web back
 * or contradict the core claim, and stores the answer on story.grounded.
 *
 * It is a signal for score.js, never a verdict: a "contradicted" answer lowers
 * the score but the AI-only floor still applies, so this alone can't hide a story.
 * Rechecked only when the core claim changes (claimCheck.hash).
 */
const HOUR = 3600e3;

/** Stories worth a grounded check, oldest-first within the window so none starve. */
async function groundedCandidates({ Story, now, minAgeHours = 2, lookbackHours = 48, limit = 20 }) {
    return Story.find({
        lastSeen: { $gte: new Date(now.getTime() - lookbackHours * HOUR) },
        firstSeen: { $lte: new Date(now.getTime() - minAgeHours * HOUR) },
        'claimCheck.stakes': 'high',
        'claimCheck.claims.0': { $exists: true },
        independentSources: { $lte: 1 },
        'review.verdict': { $exists: false },
    })
        .sort({ firstSeen: 1 })
        .limit(limit * 3)
        .select('_id title firstSeen claimCheck grounded')
        .lean()
        .then((rows) => rows.filter((s) => s.grounded?.hash !== s.claimCheck.hash).slice(0, limit));
}

/**
 * @param {object} opts
 * @param {number} opts.allowance  provider calls this run may use
 * @returns {Promise<{candidates:number, checked:number, calls:number, verdicts:object, stopped?:string}>}
 */
async function groundedPending({
    Article = require('../news/article.model'),
    Story = require('../stories/story.model'),
    now = new Date(),
    allowance = 0,
    search = require('../../providers/search/geminiGrounded').getSearchProvider(),
    log = () => {},
} = {}) {
    if (!search?.enabled) return { skipped: 'disabled' };
    if (allowance <= 0) return { skipped: 'no allowance' };
    const stories = await groundedCandidates({ Story, now, limit: allowance });
    const out = { candidates: stories.length, checked: 0, calls: 0, verdicts: {} };
    for (const s of stories) {
        if (out.calls >= allowance) break;
        const lead = await Article.findOne({ storyId: s._id }).sort({ trust: -1, publishedAt: 1 })
            .select('title description sourceName publishedAt').lean();
        const claim = s.claimCheck.claims[0].text;
        let r;
        try {
            out.calls++;
            r = await search.check({
                claim,
                context: lead ? `${lead.title}. ${lead.description || ''}` : s.title,
                source: lead?.sourceName,
                date: lead?.publishedAt ? new Date(lead.publishedAt).toISOString().slice(0, 10) : '',
            });
        } catch (error) {
            out.stopped = error.message;
            log(`grounded: ${error.message}`);
            break;
        }
        if (!r) break;
        await Story.updateOne({ _id: s._id }, {
            $set: { grounded: { hash: s.claimCheck.hash, at: now, verdict: r.verdict, note: r.note, sources: r.sources } },
        });
        out.checked++;
        out.verdicts[r.verdict] = (out.verdicts[r.verdict] || 0) + 1;
    }
    return out;
}

module.exports = { groundedPending, groundedCandidates };

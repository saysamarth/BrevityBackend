/**
 * Where the credibility score takes effect. Two switches, so rollout can go
 * shadow -> visible -> enforced:
 *
 *   VERIFY_SHOW=true     send each article's credibility to the app (the % pill)
 *   VERIFY_ENFORCE=true  feeds, search and trending show only scored articles above
 *                        the hide line; push notifications need a credible story
 *
 * With both off (the default) nothing changes for users: scores are only stored.
 */
const config = require('../../../config/verify.json');

const flag = (v) => ['1', 'true', 'yes', 'on'].includes(String(v || '').toLowerCase());
const showing = (env = process.env) => flag(env.VERIFY_SHOW) || flag(env.VERIFY_ENFORCE);
const enforcing = (env = process.env) => flag(env.VERIFY_ENFORCE);

/**
 * Mongo filter for articles readers may see: scored, and above the hide line.
 * Articles get at least a basic score in the ingest run that stores them.
 */
function visibleFilter(env = process.env) {
    return enforcing(env) ? { 'credibility.score': { $gt: config.hideBelow } } : {};
}

/** Is a story (with its verification) visible? Unscored stories count as visible in shadow mode only. */
function storyVisible(story, env = process.env) {
    if (!enforcing(env)) return true;
    return (story?.verification?.score ?? -1) > config.hideBelow;
}

/** The credibility block for the API, or undefined when not showing. */
function apiCredibility(doc, env = process.env) {
    if (!showing(env) || !doc?.credibility) return undefined;
    const { score, label, level } = doc.credibility;
    return { score, label, level };
}

/** Push notifications (breaking, digest picks) need a story this credible. */
function pushWorthy(story, { minScore = 70, minIndependent = 2, env = process.env } = {}) {
    if (!enforcing(env)) return true;
    const v = story?.verification;
    if (!v || v.label === 'opinion') return false;
    const independent = story.independentSources ?? 0;
    const official = (v.reasons || []).some((r) => r.code === 'official' || r.code === 'review_true' || r.code === 'factcheck_true');
    return v.score >= minScore && (independent >= minIndependent || official);
}

module.exports = { visibleFilter, storyVisible, apiCredibility, pushWorthy, showing, enforcing, hideBelow: config.hideBelow };

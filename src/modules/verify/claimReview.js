/**
 * Read a fact-check's verdict from its page.
 *
 * Fact-checkers mark their articles up with schema.org ClaimReview (it's how
 * Google shows fact-check snippets): `claimReviewed` is the claim, and
 * `reviewRating.alternateName` the verdict in the publisher's own words
 * ("False", "Misleading", "भ्रामक"…). We normalise that to four verdicts.
 */

const VERDICTS = ['false', 'misleading', 'true', 'unproven'];

// Checked in order: "partly false" is misleading, and "not true" is false, not true.
const VERDICT_PATTERNS = [
    ['misleading', /mislead|partly|partially|half[- ]?true|missing context|out of context|lacks context|needs context|exaggerat|clipped|cropped|cherry|satire|mixture|mixed|disputed|भ्रामक|आंशिक|अधूरा|संदर्भ/i],
    ['false', /false|fake|incorrect|wrong|untrue|not true|fabricat|hoax|scam|morphed|doctored|edited|altered|manipulated|deep ?fake|ai[- ]generated|baseless|misattributed|फर्जी|फेक|गलत|झूठ|असत्य|नकली/i],
    ['true', /\btrue\b|correct|accurate|verified|genuine|सच|सही|सत्य/i],
    ['unproven', /unproven|unverified|unsubstantiated|no evidence|insufficient|अपुष्ट/i],
];

/**
 * Map a publisher's rating to false | misleading | true | unproven, or null if unknown.
 * @param {{alternateName?:string, ratingValue?:any, bestRating?:any, worstRating?:any}|string} rating
 */
function normalizeVerdict(rating) {
    const text = typeof rating === 'string' ? rating : rating?.alternateName || rating?.name || '';
    for (const [verdict, re] of VERDICT_PATTERNS) {
        if (text && re.test(text)) return verdict;
    }
    // Numeric scale only (e.g. 1 of 5): bottom quarter false, top quarter true.
    const value = Number(rating?.ratingValue);
    const best = Number(rating?.bestRating ?? 5);
    const worst = Number(rating?.worstRating ?? 1);
    if (Number.isFinite(value) && best > worst) {
        const x = (value - worst) / (best - worst);
        if (x <= 0.25) return 'false';
        if (x >= 0.75) return 'true';
        return 'misleading';
    }
    return null;
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        try {
            // Hand-written blocks sometimes carry raw tabs/newlines inside strings.
            return JSON.parse(text.replace(/[\u0000-\u001f]+/g, ' '));
        } catch {
            return null;
        }
    }
}

function collect(node, out) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
        node.forEach((n) => collect(n, out));
        return;
    }
    const type = node['@type'];
    if (type === 'ClaimReview' || (Array.isArray(type) && type.includes('ClaimReview'))) out.push(node);
    if (node['@graph']) collect(node['@graph'], out);
}

/**
 * Next.js sites (e.g. Newschecker) ship the JSON-LD as an escaped string inside
 * their page data, not as a <script> block. Unescape and read the two fields.
 */
function extractEscaped(html) {
    const text = String(html || '');
    const at = text.search(/\\*"@type\\*"\s*:\s*\\*"ClaimReview/);
    if (at < 0) return [];
    const chunk = text.slice(at, at + 6000).replace(/\\+"/g, '"').replace(/\\+n/g, ' ');
    const field = (name) => chunk.match(new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`))?.[1];
    const claim = field('claimReviewed');
    const alternateName = field('alternateName');
    return claim ? [{ claimReviewed: claim, reviewRating: { alternateName } }] : [];
}

const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 400) : '');

/**
 * ClaimReviews found in a page's JSON-LD.
 * @param {string} html
 * @returns {{claim:string, rating:string, verdict:string|null}[]}
 */
function extractClaimReviews(html) {
    const out = [];
    const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
        const json = parseJson(m[1].trim());
        if (json) collect(json, out);
    }
    if (!out.length) out.push(...extractEscaped(html));
    return out
        .map((r) => ({
            claim: clean(r.claimReviewed),
            rating: clean(r.reviewRating?.alternateName || r.reviewRating?.name || ''),
            verdict: normalizeVerdict(r.reviewRating),
        }))
        .filter((r) => r.claim && r.verdict);
}

module.exports = { extractClaimReviews, normalizeVerdict, VERDICTS };

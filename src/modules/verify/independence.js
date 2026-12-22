/**
 * Source independence: how many *independent* voices report a story.
 *
 * Ten outlets running the same PTI copy, or TOI and ET (one owner), are not ten
 * confirmations. Story members are collapsed into voices:
 *   1. same owner group (config/sources.json "owner")       -> one voice
 *   2. agency copy, from the byline ("पीटीआई, नई दिल्ली") or a
 *      dateline ("NEW DELHI (Reuters) -")                    -> the agency's voice
 *   3. the same text at different outlets (identical title, or
 *      description word 3-gram overlap >= COPY_JACCARD)      -> one voice
 * "told PTI" or "with inputs from PTI" is attribution, not copy, and doesn't count.
 *
 * Pure and LLM-free: runs inside story recompute (src/modules/stories/clusterer.js).
 * The credibility score (fact-check pipeline) builds on independentSources.
 */

const AGENCIES = [
    { id: 'pti', names: ['PTI', 'Press Trust of India', 'पीटीआई', 'भाषा'] },
    { id: 'ani', names: ['ANI', 'Asian News International', 'एएनआई'] },
    { id: 'ians', names: ['IANS', 'आईएएनएस'] },
    { id: 'uni', names: ['UNI', 'United News of India', 'यूएनआई', 'वार्ता'] },
    { id: 'reuters', names: ['Reuters', 'रॉयटर्स'] },
    { id: 'afp', names: ['AFP', 'एएफपी'] },
    { id: 'ap', names: ['AP', 'Associated Press'] },
];

const BY_NAME = new Map(AGENCIES.flatMap((a) => a.names.map((n) => [n.toLowerCase(), a.id])));
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// "(PTI)" style dateline in the first DATELINE_CHARS of the text. Case-sensitive
// for the acronyms so "(ap)" in ordinary text doesn't match.
const DATELINE_RE = new RegExp(`\\((${AGENCIES.flatMap((a) => a.names).map(escape).join('|')})\\)`);
const DATELINE_CHARS = 160;

const COPY_JACCARD = 0.5;
const MIN_COPY_WORDS = 12; // descriptions shorter than this are too generic to call a copy
const MIN_TITLE_WORDS = 6;

/**
 * Agency whose copy this article is, or null.
 * @param {{author?:string, description?:string, title?:string}} article
 * @returns {string|null} agency id, e.g. "pti"
 */
function detectWire(article) {
    // Byline: a segment that is exactly the agency ("PTI", "By Reuters", "पीटीआई, नई दिल्ली").
    for (const seg of String(article?.author || '').split(/[,|/;()]+/)) {
        const name = seg.replace(/^\s*by\s+/i, '').replace(/[।.\s]+$/u, '').trim().toLowerCase();
        if (BY_NAME.has(name)) return BY_NAME.get(name);
    }
    for (const text of [article?.description, article?.title]) {
        const m = String(text || '').slice(0, DATELINE_CHARS).match(DATELINE_RE);
        if (m) return BY_NAME.get(m[1].toLowerCase());
    }
    return null;
}

function words(text) {
    return String(text || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
}

function shingles(ws) {
    const out = new Set();
    for (let i = 0; i + 2 < ws.length; i++) out.add(`${ws[i]} ${ws[i + 1]} ${ws[i + 2]}`);
    return out;
}

function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return inter / (a.size + b.size - inter);
}

/** True when two articles carry the same text (syndicated copy without a credit). */
function isCopy(a, b) {
    if (a._title.length >= MIN_TITLE_WORDS && a._title.join(' ') === b._title.join(' ')) return true;
    return a._sh !== null && b._sh !== null && jaccard(a._sh, b._sh) >= COPY_JACCARD;
}

let cachedOwners = null;
function defaultOwners() {
    if (!cachedOwners) cachedOwners = require('../../providers/sources').ownerMap();
    return cachedOwners;
}

/**
 * Count independent voices among a story's member articles.
 * @param {object[]} articles  members: { sourceId, sourceName, author, title, description }
 * @param {object} [opts]
 * @param {Map<string,string>} [opts.owners]  sourceId -> owner group (default: config/sources.json)
 * @returns {{independentSources:number, voices:string[]}} voices like ["ht-media", "wire:pti"]
 */
function independence(articles, { owners = defaultOwners() } = {}) {
    const items = articles.map((a) => {
        const wire = detectWire(a);
        const desc = words(a.description);
        return {
            key: wire ? `wire:${wire}` : owners.get(a.sourceId) || `source:${a.sourceId || a.sourceName || a._id}`,
            _title: words(a.title),
            _sh: desc.length >= MIN_COPY_WORDS ? shingles(desc) : null,
        };
    });

    // Union-find over voice keys: same key is one voice already; copies merge keys.
    const parent = new Map(items.map((it) => [it.key, it.key]));
    const find = (k) => {
        while (parent.get(k) !== k) {
            parent.set(k, parent.get(parent.get(k)));
            k = parent.get(k);
        }
        return k;
    };
    for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
            const a = find(items[i].key);
            const b = find(items[j].key);
            if (a !== b && isCopy(items[i], items[j])) {
                // Keep an agency as the group's name when one is involved, else the smaller key.
                const [keep, drop] = (b.startsWith('wire:') && !a.startsWith('wire:')) || (a.startsWith('wire:') === b.startsWith('wire:') && b < a) ? [b, a] : [a, b];
                parent.set(drop, keep);
            }
        }
    }
    const voices = [...new Set(items.map((it) => find(it.key)))].sort();
    return { independentSources: voices.length, voices };
}

module.exports = { independence, detectWire, AGENCIES, COPY_JACCARD };

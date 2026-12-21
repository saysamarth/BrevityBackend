/**
 * Classification step of the ingest pipeline.
 *
 * One cheap LLM call per batch of articles gives, for each article:
 *   category   one of CATEGORIES (replaces the feed's coarse category hint)
 *   entities   up to 6 { name, type }, names in English so "विराट कोहली" and
 *              "Virat Kohli" match across languages
 *   scope      local | national | international
 *   state      ISO 3166-2:IN code (e.g. IN-MH) when the story is about one state
 *   city       city name in English, when the story is about one city
 *   sentiment  positive | neutral | negative
 *
 * The LLM's answer is validated against fixed lists; anything off-list is
 * dropped rather than stored. Free-tier friendly: runs on a lite model with
 * JSON output, paced per minute and budgeted per day (see quota.js).
 */
const CATEGORIES = [
    'politics', 'business', 'technology', 'sports', 'entertainment', 'health',
    'world', 'science', 'education', 'environment', 'crime', 'lifestyle', 'other',
];
const SCOPES = ['local', 'national', 'international'];
const SENTIMENTS = ['positive', 'neutral', 'negative'];
const ENTITY_TYPES = ['person', 'org', 'place', 'event', 'other'];

/** ISO 3166-2:IN states and union territories. */
const INDIAN_STATES = {
    'IN-AN': 'Andaman and Nicobar Islands', 'IN-AP': 'Andhra Pradesh', 'IN-AR': 'Arunachal Pradesh',
    'IN-AS': 'Assam', 'IN-BR': 'Bihar', 'IN-CH': 'Chandigarh', 'IN-CT': 'Chhattisgarh',
    'IN-DH': 'Dadra and Nagar Haveli and Daman and Diu', 'IN-DL': 'Delhi', 'IN-GA': 'Goa',
    'IN-GJ': 'Gujarat', 'IN-HR': 'Haryana', 'IN-HP': 'Himachal Pradesh', 'IN-JK': 'Jammu and Kashmir',
    'IN-JH': 'Jharkhand', 'IN-KA': 'Karnataka', 'IN-KL': 'Kerala', 'IN-LA': 'Ladakh', 'IN-LD': 'Lakshadweep',
    'IN-MP': 'Madhya Pradesh', 'IN-MH': 'Maharashtra', 'IN-MN': 'Manipur', 'IN-ML': 'Meghalaya',
    'IN-MZ': 'Mizoram', 'IN-NL': 'Nagaland', 'IN-OR': 'Odisha', 'IN-PY': 'Puducherry', 'IN-PB': 'Punjab',
    'IN-RJ': 'Rajasthan', 'IN-SK': 'Sikkim', 'IN-TN': 'Tamil Nadu', 'IN-TG': 'Telangana', 'IN-TR': 'Tripura',
    'IN-UP': 'Uttar Pradesh', 'IN-UT': 'Uttarakhand', 'IN-WB': 'West Bengal',
};

const MAX_ENTITIES = 6;
const DESC_CHARS = 300;

const RESPONSE_SCHEMA = {
    type: 'OBJECT',
    properties: {
        items: {
            type: 'ARRAY',
            items: {
                type: 'OBJECT',
                properties: {
                    i: { type: 'INTEGER' },
                    category: { type: 'STRING', enum: CATEGORIES },
                    scope: { type: 'STRING', enum: SCOPES },
                    state: { type: 'STRING', nullable: true },
                    city: { type: 'STRING', nullable: true },
                    sentiment: { type: 'STRING', enum: SENTIMENTS },
                    entities: {
                        type: 'ARRAY',
                        items: {
                            type: 'OBJECT',
                            properties: {
                                name: { type: 'STRING' },
                                type: { type: 'STRING', enum: ENTITY_TYPES },
                            },
                            required: ['name', 'type'],
                        },
                    },
                },
                required: ['i', 'category', 'scope', 'sentiment', 'entities'],
            },
        },
    },
    required: ['items'],
};

const SYSTEM = `You label Indian news articles for a news app. Articles may be in any Indian language or English.
For each article return:
- category: the single best fit from the allowed list. Government policy, elections, parties, legislatures, judiciary appointments and constitutional rulings are "politics". Criminal cases, police and accidents are "crime". Use "world" for stories mainly about other countries.
- scope: "local" (one city or district), "national" (India-wide), or "international".
- state: the ISO 3166-2:IN code (for example IN-MH for Maharashtra, IN-DL for Delhi) when the story is mainly about one Indian state or union territory, else null. National institutions (Parliament, the central government, the Supreme Court, national parties) sitting in New Delhi do not make a story about Delhi: use null.
- city: the main city in English when the story is about events in one city, else null (same rule for New Delhi).
- sentiment: overall tone of the event for readers.
- entities: up to ${MAX_ENTITIES} key people, organisations, places or events, with names written in English in their common full form (for example "Virat Kohli", "Reserve Bank of India", "ISRO"). Do not include generic words.
Return one item per input article, using its number as i.`;

function articleLine(doc, i) {
    const title = (doc.title || '').replace(/\s+/g, ' ').trim();
    let desc = (doc.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (desc === title) desc = '';
    return `[${i}] (${doc.lang || '?'}; ${doc.sourceName || '?'}) ${title}${desc ? ` — ${desc.slice(0, DESC_CHARS)}` : ''}`;
}

function buildPrompt(docs) {
    return `Allowed categories: ${CATEGORIES.join(', ')}.\n\nArticles:\n${docs.map(articleLine).join('\n')}`;
}

function cleanName(s) {
    return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}

/**
 * Validate one LLM item into the fields we store. Off-list values are dropped.
 * @returns {object} $set fields (may be empty)
 */
function toClassification(item) {
    const out = {};
    if (CATEGORIES.includes(item?.category)) out.category = item.category;
    if (SCOPES.includes(item?.scope)) out.scope = item.scope;
    if (SENTIMENTS.includes(item?.sentiment)) out.sentiment = item.sentiment;
    const state = typeof item?.state === 'string' ? item.state.trim().toUpperCase() : null;
    if (state && INDIAN_STATES[state]) out.state = state;
    const city = cleanName(item?.city);
    // "New Delhi" with no state is the model tagging a national story by where Parliament sits.
    const nationalCapital = /^(new )?delhi$/i.test(city) && !out.state;
    if (city && !nationalCapital && !/^(null|none|n\/a)$/i.test(city)) out.city = city;
    if (Array.isArray(item?.entities)) {
        const seen = new Set();
        out.entities = item.entities
            .map((e) => ({ name: cleanName(e?.name), type: ENTITY_TYPES.includes(e?.type) ? e.type : 'other' }))
            .filter((e) => e.name.length >= 2 && !seen.has(e.name.toLowerCase()) && seen.add(e.name.toLowerCase()))
            .slice(0, MAX_ENTITIES);
    }
    return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set(['rate_limited', 'unavailable', 'timeout', 'empty']);

/**
 * Classify docs in batches.
 * @returns {Promise<{results:(object|null)[], calls:number, errors:string[]}>}
 *   results[i] is the $set for docs[i] ({} if the model skipped it), or null if its batch failed/was not sent
 */
async function classifyItems(docs, {
    llm,
    model,
    batchSize = 25,
    maxCalls = Infinity,
    requestsPerMinute,
    retries = 2,
    backoffMs = 20000,
    wait = sleep,
} = {}) {
    const provider = llm || require('../../providers/llm').getLLM();
    const results = new Array(docs.length).fill(null);
    const errors = [];
    let calls = 0;

    for (let start = 0; start < docs.length && calls < maxCalls; start += batchSize) {
        if (start > 0 && requestsPerMinute) await wait(Math.ceil(60000 / requestsPerMinute));
        const batch = docs.slice(start, start + batchSize);
        for (let attempt = 0; ; attempt++) {
            calls++;
            try {
                const { json } = await provider.generate({
                    model,
                    system: SYSTEM,
                    prompt: buildPrompt(batch),
                    schema: RESPONSE_SCHEMA,
                    temperature: 0,
                    maxTokens: 8192,
                    timeoutMs: 60000,
                });
                for (const item of json?.items || []) {
                    if (Number.isInteger(item?.i) && item.i >= 0 && item.i < batch.length && !results[start + item.i]) {
                        results[start + item.i] = toClassification(item);
                    }
                }
                // Items the model skipped count as done ({}), so they aren't retried forever.
                for (let k = 0; k < batch.length; k++) results[start + k] ||= {};
                break;
            } catch (error) {
                if (attempt < retries && RETRYABLE.has(error.code) && calls < maxCalls) {
                    await wait(backoffMs * 2 ** attempt);
                    continue;
                }
                errors.push(`batch@${start}: ${error.code || 'error'}: ${error.message}`);
                break;
            }
        }
    }
    return { results, calls, errors };
}

module.exports = {
    classifyItems,
    toClassification,
    buildPrompt,
    CATEGORIES,
    SCOPES,
    INDIAN_STATES,
    RESPONSE_SCHEMA,
};

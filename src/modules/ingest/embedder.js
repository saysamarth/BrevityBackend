/**
 * Embedding step of the ingest pipeline.
 *
 * Turns articles (RawItems or Article docs) into unit-length vectors using the
 * configured LLM provider (src/providers/llm). Unit length matters: providers return
 * non-normalised vectors when outputDimensionality is reduced, and normalised
 * vectors make cosine similarity a plain dot product in ranking code.
 *
 * Failure policy: a batch that still fails after retries yields nulls for its
 * items; the run continues and those items are retried on the next run.
 *
 * Quotas: Gemini's free tier counts every text in a batch as one request
 * (~100/min, ~1000/day). `requestsPerMinute` paces batches to stay under the
 * per-minute limit; `maxItems` caps a run so the daily budget is shared
 * across runs (items over the cap are returned as deferred, i.e. null).
 */
const MAX_TEXT_CHARS = 1000;
const DEFAULT_BATCH = 100; // Gemini batchEmbedContents limit
const RETRYABLE = new Set(['rate_limited', 'unavailable', 'timeout']);

/** Text that represents an article for embedding: title + description. */
function embeddingText(item) {
    const title = (item?.title || '').trim();
    const desc = (item?.description || '').trim();
    const text = desc && desc !== title ? `${title}\n${desc}` : title;
    return text.slice(0, MAX_TEXT_CHARS);
}

function normalize(vec) {
    let sum = 0;
    for (const v of vec) sum += v * v;
    const norm = Math.sqrt(sum);
    return norm ? vec.map((v) => v / norm) : vec;
}

/** Dot product of two unit vectors = cosine similarity. */
function cosine(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object[]} items
 * @param {object} [opts]
 * @param {{embed:Function}} [opts.llm]  defaults to getLLM()
 * @param {string} [opts.taskType='RETRIEVAL_DOCUMENT']
 * @param {number} [opts.batchSize=100]
 * @param {number} [opts.requestsPerMinute]  pace batches to this many texts/min (unset = no pacing)
 * @param {number} [opts.maxItems]  embed at most this many items this run; the rest are deferred
 * @param {number} [opts.retries=3]
 * @param {number} [opts.backoffMs=15000]  doubles per retry; per-minute quotas need ~a minute
 * @param {Function} [opts.wait]  injectable sleep for tests
 * @returns {Promise<{vectors: (number[]|null)[], embedded:number, failed:number, deferred:number, errors:string[]}>}
 */
async function embedItems(items, {
    llm,
    taskType = 'RETRIEVAL_DOCUMENT',
    batchSize = DEFAULT_BATCH,
    requestsPerMinute,
    maxItems = Infinity,
    retries = 3,
    backoffMs = 15000,
    wait = sleep,
} = {}) {
    const provider = llm || require('../../providers/llm').getLLM();
    const vectors = new Array(items.length).fill(null);
    const errors = [];

    // Items with no usable text are skipped (left null) rather than sent.
    const all = items.map((item, i) => ({ i, text: embeddingText(item) })).filter((x) => x.text);
    const indexed = all.slice(0, maxItems);
    const deferred = all.length - indexed.length;
    const size = requestsPerMinute ? Math.min(batchSize, requestsPerMinute) : batchSize;

    for (let start = 0; start < indexed.length; start += size) {
        if (start > 0 && requestsPerMinute) await wait(Math.ceil((size / requestsPerMinute) * 60000));
        const batch = indexed.slice(start, start + size);
        for (let attempt = 0; ; attempt++) {
            try {
                const out = await provider.embed(batch.map((x) => x.text), { taskType });
                if (!Array.isArray(out) || out.length !== batch.length) {
                    throw Object.assign(new Error(`expected ${batch.length} embeddings, got ${out?.length}`), { code: 'empty' });
                }
                out.forEach((vec, k) => { vectors[batch[k].i] = normalize(vec); });
                break;
            } catch (error) {
                if (attempt < retries && RETRYABLE.has(error.code)) {
                    await wait(backoffMs * 2 ** attempt);
                    continue;
                }
                errors.push(`batch@${start}: ${error.code || 'error'}: ${error.message}`);
                break;
            }
        }
    }

    const embedded = vectors.filter(Boolean).length;
    return { vectors, embedded, failed: indexed.length - embedded, deferred, errors };
}

module.exports = { embedItems, embeddingText, normalize, cosine, MAX_TEXT_CHARS };

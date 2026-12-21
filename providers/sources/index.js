/**
 * News sources.
 *
 * Every source implements the NewsSource interface:
 *   { id, type, lang, fetch({ since }) -> Promise<RawItem[]> }
 *
 * RawItem (provider-neutral, before enrichment):
 *   { sourceId, sourceName, url, title, description, imageUrl, author,
 *     publishedAt, lang, region, categoryHint, trust }
 *
 * Sources are built from plain config objects (see config/sources.json),
 * so adding a publisher is a config change. New source types (e.g. an API
 * like NewsData.io) get their own file and an entry in FACTORIES.
 */
const { createRssSource } = require('./rss');

const FACTORIES = {
    rss: createRssSource,
};

/** Build NewsSource instances from config entries; disabled entries are skipped. */
function createSources(configs, deps = {}) {
    return configs
        .filter((c) => c.enabled !== false)
        .map((c) => {
            const factory = FACTORIES[c.type || 'rss'];
            if (!factory) throw new Error(`Unknown source type "${c.type}" for source "${c.id}"`);
            return factory(c, deps);
        });
}

/**
 * Fetch all sources in parallel. One broken feed never fails the run:
 * failures are returned alongside the items.
 *
 * @returns {Promise<{items: object[], errors: {sourceId:string, message:string}[]}>}
 */
async function fetchAll(sources, { since, concurrency = 8 } = {}) {
    const items = [];
    const errors = [];
    const queue = [...sources];

    async function worker() {
        while (queue.length) {
            const source = queue.shift();
            try {
                items.push(...(await source.fetch({ since })));
            } catch (error) {
                errors.push({ sourceId: source.id, message: error.message });
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, sources.length) }, worker));
    return { items, errors };
}

module.exports = { createSources, fetchAll, availableTypes: Object.keys(FACTORIES) };

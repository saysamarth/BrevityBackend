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
const fs = require('fs');
const path = require('path');
const { createRssSource } = require('./rss');

const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', '..', '..', 'config', 'sources.json');
const LANG_RE = /^[a-z]{2,3}$/;

const FACTORIES = {
    rss: createRssSource,
};

/**
 * Check source configs up front so a typo fails CI, not the 3am ingest run.
 * @returns {string[]} problems (empty when valid)
 */
function validateSourceConfigs(configs) {
    if (!Array.isArray(configs)) return ['sources config must be an array'];
    const problems = [];
    const ids = new Set();
    configs.forEach((c, i) => {
        const at = `sources[${i}]${c?.id ? ` (${c.id})` : ''}`;
        // owner: the company behind the outlet. Sister outlets (TOI + ET, HT + Mint,
        // every BBC language service) share one, so they count as one confirmation.
        for (const key of ['id', 'name', 'url', 'lang', 'owner']) {
            if (!c?.[key]) problems.push(`${at}: missing "${key}"`);
        }
        if (c?.id && ids.has(c.id)) problems.push(`${at}: duplicate id`);
        if (c?.id) ids.add(c.id);
        if (c?.id && !/^[a-z0-9-]+$/.test(c.id)) problems.push(`${at}: id must be kebab-case`);
        if (c?.owner && !/^[a-z0-9-]+$/.test(c.owner)) problems.push(`${at}: owner must be kebab-case`);
        if (c?.url && !/^https:\/\//.test(c.url)) problems.push(`${at}: url must be https`);
        if (c?.lang && !LANG_RE.test(c.lang)) problems.push(`${at}: lang must be ISO 639 code`);
        if (c?.type && !FACTORIES[c.type]) problems.push(`${at}: unknown type "${c.type}"`);
        if (c?.trust !== undefined && !(c.trust >= 0 && c.trust <= 1)) problems.push(`${at}: trust must be 0..1`);
        if (c?.ogImage !== undefined && typeof c.ogImage !== 'boolean') problems.push(`${at}: ogImage must be true/false`);
    });
    return problems;
}

/** Read and validate config/sources.json (or another path). Throws on invalid config. */
function loadSourceConfigs(file = DEFAULT_CONFIG_PATH) {
    const configs = JSON.parse(fs.readFileSync(file, 'utf8'));
    const problems = validateSourceConfigs(configs);
    if (problems.length) throw new Error(`Invalid sources config:\n  ${problems.join('\n  ')}`);
    return configs;
}

/**
 * sourceId → owner group for every configured source (disabled ones too, since
 * their older articles may still be in stories).
 * @returns {Map<string,string>}
 */
function ownerMap(configs = loadSourceConfigs()) {
    return new Map(configs.map((c) => [c.id, c.owner]));
}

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

module.exports = {
    createSources,
    fetchAll,
    loadSourceConfigs,
    validateSourceConfigs,
    ownerMap,
    availableTypes: Object.keys(FACTORIES),
};

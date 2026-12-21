const Parser = require('rss-parser');
const { stripHtml, canonicalUrl, parseDate, firstImageInHtml, truncate } = require('./normalize');

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_DESCRIPTION = 600;

/**
 * User-Agent presets. We identify as a bot by default; a few publishers
 * (e.g. PIB) reject non-browser agents, so a source can opt into "browser".
 */
const USER_AGENTS = {
    bot: 'BlyFtBot/1.0 (+news aggregator)',
    browser: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
};

function resolveUserAgent(ua) {
    return USER_AGENTS[ua || 'bot'] || ua;
}

function buildParser(timeoutMs, userAgent) {
    return new Parser({
        timeout: timeoutMs,
        headers: {
            'User-Agent': resolveUserAgent(userAgent),
            Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8',
        },
        customFields: {
            item: [
                ['media:content', 'mediaContent', { keepArray: true }],
                ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
                ['content:encoded', 'contentEncoded'],
                ['dc:creator', 'creator'],
            ],
        },
    });
}

/** Best image for an item: enclosure > media:content > media:thumbnail > <img> in body. */
function pickImage(item) {
    const fromMedia = (arr) => (Array.isArray(arr) ? arr.map((m) => m?.$?.url).find(Boolean) : null);
    const enclosure = item.enclosure?.type?.startsWith?.('image') || !item.enclosure?.type ? item.enclosure?.url : null;
    return (
        enclosure ||
        fromMedia(item.mediaContent) ||
        fromMedia(item.mediaThumbnail) ||
        firstImageInHtml(item.contentEncoded) ||
        firstImageInHtml(item.content) ||
        null
    );
}

/**
 * Map one parsed feed item to a RawItem, or null if it's unusable
 * (no title, no valid link, or older than `since`).
 */
function toRawItem(item, source, since) {
    const url = canonicalUrl(item.link || item.guid);
    const title = stripHtml(item.title);
    if (!url || !title) return null;

    const publishedAt = parseDate(item.isoDate || item.pubDate);
    if (since && publishedAt && publishedAt < since) return null;

    const body = stripHtml(item.contentSnippet || item.content || item.summary || item.contentEncoded || '');
    const image = pickImage(item);

    return {
        sourceId: source.id,
        sourceName: source.name,
        url,
        title,
        description: truncate(body === title ? '' : body, MAX_DESCRIPTION),
        imageUrl: image ? canonicalUrl(image) || image : null,
        author: stripHtml(item.creator || item.author || '') || null,
        publishedAt: publishedAt || null,
        lang: source.lang,
        region: source.region || null,
        categoryHint: source.category || null,
        trust: source.trust ?? 0.5,
    };
}

/**
 * NewsSource backed by an RSS/Atom feed.
 *
 * @param {object} cfg  one entry of config/sources.json
 * @param {string} cfg.id        stable unique id, e.g. "thehindu-national"
 * @param {string} cfg.name      display name of the publisher
 * @param {string} cfg.url       feed URL
 * @param {string} cfg.lang      ISO 639-1 language code, e.g. "en", "hi"
 * @param {string} [cfg.region]  e.g. "IN", "IN-MH"
 * @param {string} [cfg.category] hint such as "national", "business"
 * @param {number} [cfg.trust]   0..1 editorial trust score used in ranking
 * @param {string} [cfg.userAgent] "bot" (default), "browser", or a literal UA string
 * @param {object} [deps]
 * @param {{parseURL:(url:string)=>Promise<any>}} [deps.parser] injectable for tests
 */
function createRssSource(cfg, { parser, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    for (const key of ['id', 'name', 'url', 'lang']) {
        if (!cfg?.[key]) throw new Error(`RSS source is missing "${key}"`);
    }
    const p = parser || buildParser(timeoutMs, cfg.userAgent);

    return {
        id: cfg.id,
        type: 'rss',
        lang: cfg.lang,

        /**
         * @param {{since?: Date}} [opts]
         * @returns {Promise<object[]>} RawItem[] (deduped by URL within the feed)
         */
        async fetch({ since } = {}) {
            const feed = await p.parseURL(cfg.url);
            const seen = new Set();
            const items = [];
            for (const item of feed.items || []) {
                const raw = toRawItem(item, cfg, since);
                if (raw && !seen.has(raw.url)) {
                    seen.add(raw.url);
                    items.push(raw);
                }
            }
            return items;
        },
    };
}

module.exports = { createRssSource, toRawItem, pickImage, resolveUserAgent, USER_AGENTS };

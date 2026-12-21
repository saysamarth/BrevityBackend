/**
 * Image fallback: many feeds (ET, Amar Ujala, Oneindia, …) ship items without an
 * image, and the app renders image cards. The article page almost always has an
 * og:image / twitter:image tag, so read the page <head> and take it from there.
 *
 * Bounded: a per-run cap, a small concurrency pool, a short timeout, and only the
 * first ~512 KB of HTML is read. Every article is checked once (imageCheckedAt).
 */
const axios = require('axios');
const { USER_AGENTS } = require('../../providers/sources/rss');

const HOUR = 3600e3;
const MAX_HTML_BYTES = 512 * 1024;

/** Site-wide placeholders some publishers use when an article has no image. */
const GENERIC_IMAGE_RE = /(\/logo[^/]*\.(png|jpe?g|svg|webp)|og-image\.png|default[-_]?(image|og|share)|placeholder|\/theme\/images\/)/i;

function decodeEntities(s) {
    return s.replace(/&amp;/g, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function metaContent(html, key) {
    // <meta property="og:image" content="…"> with the attributes in either order.
    const tags = html.match(/<meta\b[^>]*>/gi) || [];
    for (const tag of tags) {
        const name = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
        if (name !== key) continue;
        const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1]?.trim();
        if (content) return decodeEntities(content);
    }
    return null;
}

/**
 * The page's share image, or null. Relative URLs resolve against pageUrl;
 * generic site logos are rejected.
 */
function extractOgImage(html, pageUrl) {
    if (!html) return null;
    for (const key of ['og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src']) {
        const raw = metaContent(html, key);
        if (!raw) continue;
        let url;
        try {
            url = new URL(raw, pageUrl);
        } catch {
            continue;
        }
        if (!/^https?:$/.test(url.protocol)) continue;
        if (url.protocol === 'http:') url.protocol = 'https:'; // the app loads images over https
        if (GENERIC_IMAGE_RE.test(url.pathname)) continue;
        return url.toString();
    }
    return null;
}

/** Read at most MAX_HTML_BYTES of a page, stopping early after </head>. */
async function fetchHead(url, { http = axios, timeoutMs = 8000 } = {}) {
    const res = await http.get(url, {
        headers: { 'User-Agent': USER_AGENTS.browser, Accept: 'text/html,application/xhtml+xml' },
        timeout: timeoutMs,
        responseType: 'stream',
        maxRedirects: 5,
    });
    return new Promise((resolve, reject) => {
        let html = '';
        const stream = res.data;
        const done = () => {
            stream.destroy();
            resolve(html);
        };
        stream.on('data', (chunk) => {
            html += chunk.toString('utf8');
            if (html.length >= MAX_HTML_BYTES || /<\/head>/i.test(html)) done();
        });
        stream.on('end', () => resolve(html));
        stream.on('error', reject);
        setTimeout(done, timeoutMs).unref?.();
    });
}

/** Run fn over items with at most `limit` in flight. */
async function pool(items, limit, fn) {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            await fn(items[i], i);
        }
    });
    await Promise.all(workers);
}

/**
 * Fill urlToImage for recent ingested articles that have none.
 * @returns {Promise<{checked:number, found:number}>}
 */
async function fillMissingImages({
    Article,
    now = new Date(),
    perRunCap = 150,
    concurrency = 8,
    maxAgeHours = 48,
    skipSources = [],
    fetchHtml = fetchHead,
}) {
    if (!perRunCap) return { checked: 0, found: 0 };
    const docs = await Article.find({
        origin: 'ingest',
        urlToImage: { $in: [null, ''] },
        imageCheckedAt: { $exists: false },
        publishedAt: { $gte: new Date(now.getTime() - maxAgeHours * HOUR) },
        ...(skipSources.length ? { sourceId: { $nin: skipSources } } : {}),
    })
        .sort({ publishedAt: -1 })
        .limit(perRunCap)
        .select('_id url')
        .lean();

    const images = new Array(docs.length).fill(null);
    await pool(docs, concurrency, async (doc, i) => {
        try {
            images[i] = extractOgImage(await fetchHtml(doc.url), doc.url);
        } catch {
            // Blocked, slow or gone: leave it image-less; it is marked checked below.
        }
    });

    const ops = docs.map((doc, i) => ({
        updateOne: {
            filter: { _id: doc._id },
            update: { $set: { imageCheckedAt: now, ...(images[i] ? { urlToImage: images[i] } : {}) } },
        },
    }));
    if (ops.length) await Article.bulkWrite(ops, { ordered: false });
    return { checked: docs.length, found: images.filter(Boolean).length };
}

module.exports = { fillMissingImages, extractOgImage, fetchHead, pool, GENERIC_IMAGE_RE };

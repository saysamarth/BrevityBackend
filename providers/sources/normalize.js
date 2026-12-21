/**
 * Helpers that turn messy feed fields into clean, comparable values.
 */

const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|ref$|ref_src$|cmpid$|ito$|from$)/i;

/** Remove tags/entities and collapse whitespace. */
function stripHtml(html = '') {
    return String(html)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Canonical form of an article URL so the same story from the same site
 * dedupes: https, no hash, no tracking params, no trailing slash.
 * Returns null for anything that isn't an http(s) URL.
 */
function canonicalUrl(raw) {
    if (!raw) return null;
    let u;
    try {
        u = new URL(String(raw).trim());
    } catch {
        return null;
    }
    if (!/^https?:$/.test(u.protocol)) return null;
    u.protocol = 'https:';
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    for (const key of [...u.searchParams.keys()]) {
        if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
    }
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
        u.pathname = u.pathname.replace(/\/+$/, '');
    }
    return u.toString();
}

/** Parse a feed date; returns null when missing, invalid or in the future (>1h). */
function parseDate(value) {
    if (!value) return null;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    if (d.getTime() > Date.now() + 60 * 60 * 1000) return null;
    return d;
}

/** First <img src> found in an HTML fragment. */
function firstImageInHtml(html = '') {
    const m = String(html).match(/<img[^>]+src=["']([^"']+)["']/i);
    return m ? m[1] : null;
}

/** Truncate on a word boundary. */
function truncate(text, max) {
    if (!text || text.length <= max) return text || '';
    const cut = text.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trim()}…`;
}

module.exports = { stripHtml, canonicalUrl, parseDate, firstImageInHtml, truncate };

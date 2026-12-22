/**
 * Server-rendered share page for /n/:id: rich link previews (Open Graph /
 * Twitter tags) in WhatsApp, X, Telegram…, a readable summary for people
 * without the app, a link to the publisher, and "Open in BlyFt".
 * Pure function of its inputs; everything user-visible is escaped.
 */

const ANDROID_PACKAGE = 'com.unity.blyft';

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Only http(s) URLs may become links or images. */
function safeUrl(url) {
    try {
        const u = new URL(String(url));
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
    } catch {
        return null;
    }
}

function clip(text, n) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

function formatDate(d) {
    const date = d ? new Date(d) : null;
    if (!date || Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

/** Android: open the app if installed, else the Play Store. */
function openInAppHref(pageUrl, { androidPackage = ANDROID_PACKAGE } = {}) {
    const u = new URL(pageUrl);
    const store = `https://play.google.com/store/apps/details?id=${androidPackage}`;
    return `intent://${u.host}${u.pathname}#Intent;scheme=https;package=${androidPackage};S.browser_fallback_url=${encodeURIComponent(store)};end`;
}

/**
 * @param {object} p
 * @param {object} p.article   { title, description, url, urlToImage, sourceName, publishedAt, lang }
 * @param {string} p.pageUrl   canonical https URL of this page
 * @param {Array}  [p.coverage] other outlets' articles on the same story
 */
/** "82% credible" pill, or a clear warning for stories rated false. */
function credibilityLine(c) {
    if (!c || typeof c.score !== 'number') return '';
    if (c.label === 'false') return '<p class="cred false">Rated false by fact-checkers. BlyFt does not show this story.</p>';
    if (c.label === 'opinion') return '<p class="cred">Opinion</p>';
    return `<p class="cred">${Math.round(c.score)}% credible · BlyFt check</p>`;
}

function renderSharePage({ article, pageUrl, coverage = [], credibility }) {
    const title = clip(article.title, 200);
    const description = clip(article.description, 300);
    const image = safeUrl(article.urlToImage);
    const source = safeUrl(article.url);
    const lang = /^[a-z]{2,3}$/.test(article.lang || '') ? article.lang : 'en';
    const meta = [article.sourceName, formatDate(article.publishedAt)].filter(Boolean).join(' · ');
    const others = coverage
        .map((a) => ({ ...a, href: safeUrl(a.url) }))
        .filter((a) => a.href)
        .slice(0, 5);

    return `<!DOCTYPE html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · BlyFt</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(pageUrl)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="BlyFt">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description || meta)}">
<meta property="og:url" content="${esc(pageUrl)}">
${image ? `<meta property="og:image" content="${esc(image)}">\n<meta name="twitter:image" content="${esc(image)}">` : ''}
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description || meta)}">
<meta property="al:android:package" content="${ANDROID_PACKAGE}">
<meta property="al:android:url" content="${esc(pageUrl)}">
<meta property="al:android:app_name" content="BlyFt">
<style>
  :root { color-scheme: light dark; --bg:#0d1117; --card:#161b22; --fg:#e6edf3; --muted:#8b949e; --accent:#2196f3; }
  @media (prefers-color-scheme: light) { :root { --bg:#f6f8fa; --card:#fff; --fg:#1f2328; --muted:#59636e; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif; }
  main { max-width:680px; margin:0 auto; padding:16px; }
  .brand { display:flex; align-items:center; justify-content:space-between; margin:4px 0 16px; }
  .brand b { font-size:20px; letter-spacing:.5px; }
  .card { background:var(--card); border-radius:16px; overflow:hidden; box-shadow:0 1px 3px rgba(0,0,0,.2); }
  .hero { width:100%; aspect-ratio:16/9; object-fit:cover; display:block; background:#222; }
  .body { padding:18px 20px 22px; }
  .meta { color:var(--muted); font-size:14px; margin:0 0 6px; text-transform:uppercase; letter-spacing:.4px; }
  h1 { font-size:24px; line-height:1.3; margin:0 0 12px; }
  .desc { margin:0 0 18px; }
  .btn { display:block; text-align:center; text-decoration:none; padding:13px 16px; border-radius:12px; font-weight:600; margin-top:10px; }
  .primary { background:var(--accent); color:#fff; }
  .secondary { border:1px solid var(--muted); color:var(--fg); }
  h2 { font-size:16px; margin:26px 4px 8px; color:var(--muted); font-weight:600; }
  ul { list-style:none; padding:0; margin:0; }
  li a { display:block; padding:12px 14px; margin-bottom:8px; background:var(--card); border-radius:12px; color:var(--fg); text-decoration:none; }
  li small { display:block; color:var(--muted); font-size:13px; }
  .cred { display:inline-block; font-size:13px; font-weight:600; padding:4px 10px; border-radius:999px; margin:0 0 8px; background:var(--card); border:1px solid var(--muted); }
  .cred.false { background:#fdecea; color:#a3261b; border-color:#e9a39b; }
  footer { color:var(--muted); font-size:13px; text-align:center; margin:28px 0 12px; }
</style>
</head>
<body>
<main>
  <div class="brand"><b>BlyFt</b><span style="color:var(--muted);font-size:14px">News that gets you</span></div>
  <article class="card">
    ${image ? `<img class="hero" src="${esc(image)}" alt="" referrerpolicy="no-referrer">` : ''}
    <div class="body">
      ${meta ? `<p class="meta">${esc(meta)}</p>` : ''}
      ${credibilityLine(credibility)}
      <h1>${esc(title)}</h1>
      ${description ? `<p class="desc">${esc(description)}</p>` : ''}
      <a class="btn primary" href="${esc(openInAppHref(pageUrl))}">Open in BlyFt</a>
      ${source ? `<a class="btn secondary" href="${esc(source)}" rel="noopener nofollow">Read the full story at ${esc(article.sourceName || 'the publisher')}</a>` : ''}
    </div>
  </article>
  ${others.length ? `<h2>More coverage</h2>
  <ul>
    ${others.map((a) => `<li><a href="${esc(a.href)}" rel="noopener nofollow">${esc(clip(a.title, 140))}<small>${esc(a.sourceName || '')}</small></a></li>`).join('\n    ')}
  </ul>` : ''}
  <footer>Headline and summary © ${esc(article.sourceName || 'the publisher')}. BlyFt links to the original article.</footer>
</main>
</body>
</html>`;
}

function renderNotFound() {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Story not found · BlyFt</title><meta name="robots" content="noindex"></head><body style="font:16px system-ui;text-align:center;padding:48px 16px"><h1>This story is no longer available</h1><p>It may have expired: shared stories are kept for about a month.</p></body></html>`;
}

module.exports = { renderSharePage, renderNotFound, esc, safeUrl, openInAppHref, ANDROID_PACKAGE };

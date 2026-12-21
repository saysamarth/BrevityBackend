const test = require('node:test');
const assert = require('node:assert/strict');
const { renderSharePage, esc, safeUrl, openInAppHref } = require('../src/modules/share/sharePage');
const { publicBaseUrl } = require('../src/modules/share/share.controller');

const article = {
    title: 'ISRO launches <PSLV> & "more"',
    description: 'A big day for India\'s space programme.',
    url: 'https://www.thehindu.com/sci-tech/isro',
    urlToImage: 'https://th-i.thgim.com/x.jpg',
    sourceName: 'The Hindu',
    publishedAt: new Date('2026-12-22T06:00:00Z'),
    lang: 'en',
};
const pageUrl = 'https://blyft.example/n/6b2996f40360d11521c89094';

test('esc and safeUrl', () => {
    assert.equal(esc('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
    assert.equal(safeUrl('javascript:alert(1)'), null);
    assert.equal(safeUrl('not a url'), null);
    assert.equal(safeUrl('https://a.b/c'), 'https://a.b/c');
});

test('renderSharePage: preview tags, escaped text, publisher link, open-in-app', () => {
    const html = renderSharePage({ article, pageUrl, coverage: [{ title: 'Other take', url: 'https://ndtv.com/x', sourceName: 'NDTV' }, { title: 'Bad', url: 'javascript:x' }] });
    assert.ok(html.includes('<meta property="og:title" content="ISRO launches &lt;PSLV&gt; &amp; &quot;more&quot;">'));
    assert.ok(html.includes('<meta property="og:image" content="https://th-i.thgim.com/x.jpg">'));
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.ok(html.includes(`<link rel="canonical" href="${pageUrl}">`));
    assert.ok(html.includes('href="https://www.thehindu.com/sci-tech/isro"'));
    assert.ok(html.includes('Read the full story at The Hindu'));
    assert.ok(html.includes('intent://blyft.example/n/6b2996f40360d11521c89094#Intent;scheme=https;package=com.unity.blyft;'));
    assert.ok(html.includes('More coverage') && html.includes('NDTV'));
    assert.ok(!html.includes('javascript:'));
    assert.ok(!html.includes('<PSLV>'));
    assert.ok(html.includes('22 Dec 2026'));
});

test('renderSharePage: no image → summary card, unsafe image dropped', () => {
    const html = renderSharePage({ article: { ...article, urlToImage: 'data:image/png;base64,xx', lang: 'hi"><script>' }, pageUrl });
    assert.ok(html.includes('<meta name="twitter:card" content="summary">'));
    assert.ok(!html.includes('og:image'));
    assert.ok(html.startsWith('<!DOCTYPE html>\n<html lang="en">'));
    assert.ok(!html.includes('More coverage'));
});

test('openInAppHref falls back to the Play Store', () => {
    const href = openInAppHref(pageUrl);
    assert.ok(href.includes('S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dcom.unity.blyft'));
});

test('publicBaseUrl: env first, else the request host', () => {
    const req = { protocol: 'https', get: () => 'brevity-backend-khaki.vercel.app' };
    assert.equal(publicBaseUrl(req, { PUBLIC_BASE_URL: 'https://blyft.app/' }), 'https://blyft.app');
    assert.equal(publicBaseUrl(req, {}), 'https://brevity-backend-khaki.vercel.app');
});

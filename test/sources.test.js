const test = require('node:test');
const assert = require('node:assert/strict');
const Parser = require('rss-parser');

const { createRssSource } = require('../src/providers/sources/rss');
const { createSources, fetchAll } = require('../src/providers/sources');
const { canonicalUrl, stripHtml, parseDate, truncate } = require('../src/providers/sources/normalize');

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:dc="http://purl.org/dc/elements/1.1/">
<channel><title>Test Feed</title>
  <item>
    <title><![CDATA[ISRO launches <b>new</b> satellite]]></title>
    <link>http://Example.com/news/isro-launch/?utm_source=rss&amp;id=7#top</link>
    <description><![CDATA[<p>The rocket lifted off &amp; reached orbit.</p><img src="https://img.example.com/isro.jpg"/>]]></description>
    <pubDate>Mon, 21 Dec 2026 06:00:00 GMT</pubDate>
    <dc:creator>Staff Reporter</dc:creator>
  </item>
  <item>
    <title>इसरो ने नया उपग्रह लॉन्च किया</title>
    <link>https://example.com/hindi/isro</link>
    <media:content url="https://img.example.com/hi.jpg" medium="image"/>
    <pubDate>Mon, 21 Dec 2026 05:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Old story</title>
    <link>https://example.com/old</link>
    <pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>
  </item>
  <item>
    <title>Duplicate of first via tracking link</title>
    <link>https://example.com/news/isro-launch?utm_medium=x&amp;id=7</link>
  </item>
  <item><title>No link at all</title></item>
</channel></rss>`;

/** Parser stand-in that runs the real rss-parser on the fixture instead of the network. */
const fixtureParser = (xml = FEED) => {
    const real = new Parser({
        customFields: {
            item: [
                ['media:content', 'mediaContent', { keepArray: true }],
                ['media:thumbnail', 'mediaThumbnail', { keepArray: true }],
                ['content:encoded', 'contentEncoded'],
                ['dc:creator', 'creator'],
            ],
        },
    });
    return { parseURL: () => real.parseString(xml) };
};

const CFG = { id: 'test-feed', name: 'Test Publisher', url: 'https://example.com/rss', lang: 'en', region: 'IN', category: 'national', trust: 0.8 };

test('normalize: canonicalUrl strips tracking, hash, trailing slash; forces https', () => {
    assert.equal(canonicalUrl('http://Example.com/a/b/?utm_source=x&id=7#frag'), 'https://example.com/a/b?id=7');
    assert.equal(canonicalUrl('https://example.com/'), 'https://example.com/');
    assert.equal(canonicalUrl('javascript:alert(1)'), null);
    assert.equal(canonicalUrl('not a url'), null);
});

test('normalize: stripHtml, parseDate, truncate', () => {
    assert.equal(stripHtml('<p>A &amp; B</p>\n<br/> C'), 'A & B C');
    assert.equal(parseDate('garbage'), null);
    assert.equal(parseDate(new Date(Date.now() + 3 * 3600e3).toISOString()), null, 'future dates rejected');
    assert.ok(parseDate('Mon, 21 Dec 2026 06:00:00 GMT') instanceof Date);
    assert.equal(truncate('one two three four', 9), 'one two…');
});

test('rss: maps items to clean RawItems with source metadata', async () => {
    const source = createRssSource(CFG, { parser: fixtureParser() });
    const items = await source.fetch();

    // 5 items in: one has no link, one duplicates the first after canonicalisation.
    assert.equal(items.length, 3);

    const [isro, hindi] = items;
    assert.equal(isro.title, 'ISRO launches new satellite');
    assert.equal(isro.url, 'https://example.com/news/isro-launch?id=7');
    assert.equal(isro.description, 'The rocket lifted off & reached orbit.');
    assert.equal(isro.imageUrl, 'https://img.example.com/isro.jpg', 'falls back to <img> in description');
    assert.equal(isro.author, 'Staff Reporter');
    assert.equal(isro.publishedAt.toISOString(), '2026-12-21T06:00:00.000Z');
    assert.deepEqual(
        { sourceId: isro.sourceId, sourceName: isro.sourceName, lang: isro.lang, region: isro.region, categoryHint: isro.categoryHint, trust: isro.trust },
        { sourceId: 'test-feed', sourceName: 'Test Publisher', lang: 'en', region: 'IN', categoryHint: 'national', trust: 0.8 },
    );

    assert.equal(hindi.title, 'इसरो ने नया उपग्रह लॉन्च किया');
    assert.equal(hindi.imageUrl, 'https://img.example.com/hi.jpg', 'uses media:content');
});

test('rss: since filter drops older items', async () => {
    const source = createRssSource(CFG, { parser: fixtureParser() });
    const items = await source.fetch({ since: new Date('2026-12-20T00:00:00Z') });
    assert.ok(!items.some((i) => i.title === 'Old story'));
});

test('rss: config validation', () => {
    assert.throws(() => createRssSource({ id: 'x', name: 'X', url: 'https://x' }), /missing "lang"/);
});

test('createSources + fetchAll: skips disabled, isolates failing feeds', async () => {
    const broken = { parseURL: async () => { throw new Error('ECONNRESET'); } };
    const sources = [
        ...createSources([CFG], { parser: fixtureParser() }),
        ...createSources([{ ...CFG, id: 'broken' }], { parser: broken }),
        ...createSources([{ ...CFG, id: 'off', enabled: false }]),
    ];
    assert.equal(sources.length, 2);

    const { items, errors } = await fetchAll(sources);
    assert.equal(items.length, 3);
    assert.deepEqual(errors, [{ sourceId: 'broken', message: 'ECONNRESET' }]);

    assert.throws(() => createSources([{ ...CFG, type: 'carrier-pigeon' }]), /Unknown source type/);
});

test('rss: userAgent presets resolve, literal strings pass through', () => {
    const { resolveUserAgent, USER_AGENTS } = require('../src/providers/sources/rss');
    assert.equal(resolveUserAgent(), USER_AGENTS.bot);
    assert.equal(resolveUserAgent('browser'), USER_AGENTS.browser);
    assert.equal(resolveUserAgent('MyAgent/2.0'), 'MyAgent/2.0');
});

test('config: validateSourceConfigs reports every problem', () => {
    const { validateSourceConfigs } = require('../src/providers/sources');
    const problems = validateSourceConfigs([
        { id: 'ok', name: 'OK', url: 'https://ok', lang: 'en', owner: 'ok' },
        { id: 'ok', name: 'Dup', url: 'https://dup', lang: 'en', owner: 'dup' },
        { id: 'Bad_Id', name: 'X', url: 'http://insecure', lang: 'English', trust: 2, type: 'fax', owner: 'Bad Owner' },
        { name: 'No id' },
    ]);
    const text = problems.join('\n');
    for (const expected of ['duplicate id', 'kebab-case', 'must be https', 'ISO 639', 'trust must be', 'unknown type', 'missing "id"', 'missing "url"', 'missing "owner"', 'owner must be kebab-case']) {
        assert.match(text, new RegExp(expected));
    }
    assert.deepEqual(validateSourceConfigs([{ id: 'ok', name: 'OK', url: 'https://ok', lang: 'en', owner: 'ok-media' }]), []);
});

test('config: shipped config/sources.json is valid and multilingual', () => {
    const { loadSourceConfigs, createSources } = require('../src/providers/sources');
    const configs = loadSourceConfigs();
    const langs = new Set(configs.map((c) => c.lang));
    for (const l of ['en', 'hi', 'mr', 'bn', 'ta', 'te', 'kn', 'ml', 'gu', 'pa']) assert.ok(langs.has(l), `missing ${l}`);
    assert.equal(createSources(configs).length, configs.filter((c) => c.enabled !== false).length);
});

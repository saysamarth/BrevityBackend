const test = require('node:test');
const assert = require('node:assert/strict');
const { independence, detectWire } = require('../src/modules/verify/independence');
const { summarizeStory } = require('../src/modules/stories/clusterer');
const { loadSourceConfigs, ownerMap } = require('../src/providers/sources');

const owners = new Map([
    ['toi-top', 'times-group'],
    ['et-top', 'times-group'],
    ['hindustantimes-india', 'ht-media'],
    ['livemint-news', 'ht-media'],
    ['ndtv-top', 'ndtv'],
    ['thehindu-national', 'the-hindu-group'],
    ['amarujala-breaking', 'amar-ujala'],
    ['bbc-hindi', 'bbc'],
    ['bbc-tamil', 'bbc'],
]);

const PTI_TEXT = 'The Reserve Bank of India kept the repo rate unchanged at 6.5 per cent on Friday, citing sticky food inflation and a strong growth outlook for the year';

test('detectWire: bylines and datelines name the agency', () => {
    assert.equal(detectWire({ author: 'पीटीआई, नई दिल्ली' }), 'pti');
    assert.equal(detectWire({ author: 'पीटीआई, नई दिल्ली।' }), 'pti');
    assert.equal(detectWire({ author: 'By Reuters' }), 'reuters');
    assert.equal(detectWire({ author: 'AP' }), 'ap');
    assert.equal(detectWire({ description: 'NEW DELHI, Dec 21 (Reuters) - India said on Monday…' }), 'reuters');
    assert.equal(detectWire({ description: 'मुंबई (भाषा) रिजर्व बैंक ने…' }), 'pti');
    assert.equal(detectWire({ title: 'Rupee rises 10 paise (IANS)' }), 'ians');
});

test('detectWire: attribution and ordinary bylines are not wire copy', () => {
    for (const a of [
        { author: 'TNN' },
        { author: 'RK LAXMI' },
        { author: 'AP Singh' },
        { author: 'With inputs from PTI' },
        { description: 'He flew to Moscow, his relative Sujal Soni told PTI on Monday.' },
        { description: 'न्यूज एजेंसी ANI को एक प्रत्यक्षदर्शी ने बताया' },
        { description: `${'x'.repeat(200)} (PTI)` }, // past the dateline
        { description: 'Officials said the (ap) code was wrong' }, // lower case
        {},
    ]) {
        assert.equal(detectWire(a), null, JSON.stringify(a));
    }
});

test('independence: sister outlets count once', () => {
    const r = independence([
        { sourceId: 'toi-top', title: 'Bus crash in Delhi kills six', description: 'A DTC bus lost control near Hamdard junction' },
        { sourceId: 'et-top', title: 'Delhi: six dead after bus rams vehicles', description: 'The electric bus crashed into a wall' },
        { sourceId: 'hindustantimes-india', title: 'Six killed in Sangam Vihar accident', description: 'At least six people were killed' },
        { sourceId: 'livemint-news', title: 'DTC bus accident toll rises', description: 'Driver arrested after crash' },
        { sourceId: 'ndtv-top', title: 'Route 440 bus crashes', description: 'The bus was proceeding towards Lado Sarai' },
    ], { owners });
    assert.equal(r.independentSources, 3);
    assert.deepEqual(r.voices, ['ht-media', 'ndtv', 'times-group']);
});

test('independence: the same wire copy at different outlets is one voice', () => {
    const r = independence([
        { sourceId: 'amarujala-breaking', author: 'पीटीआई, नई दिल्ली', title: 'आरबीआई ने दरें नहीं बदलीं', description: 'रिजर्व बैंक ने रेपो दर' },
        { sourceId: 'ndtv-top', title: 'RBI holds repo rate (PTI)', description: 'Rates unchanged' },
        { sourceId: 'thehindu-national', title: 'RBI keeps rates on hold', description: 'Our correspondent reports from Mumbai on the policy' },
    ], { owners });
    assert.deepEqual(r.voices, ['the-hindu-group', 'wire:pti']);
});

test('independence: uncredited copies (same text) merge, and keep the agency name', () => {
    const r = independence([
        { sourceId: 'ndtv-top', title: 'RBI keeps repo rate unchanged', description: `${PTI_TEXT}.` },
        { sourceId: 'hindustantimes-india', title: 'Repo rate unchanged', description: `${PTI_TEXT}, officials said.` },
        { sourceId: 'thehindu-national', author: 'PTI', title: 'Policy: RBI holds', description: 'Short' },
        { sourceId: 'toi-top', title: 'RBI keeps repo rate unchanged at 6.5%', description: `${PTI_TEXT}.` },
    ], { owners });
    // ndtv, ht-media and times-group ran the same text: one voice. The credited PTI item
    // has different text, so it stays a second voice.
    assert.deepEqual(r.voices, ['ht-media', 'wire:pti']);

    const credited = independence([
        { sourceId: 'ndtv-top', title: 'RBI keeps repo rate unchanged', description: PTI_TEXT },
        { sourceId: 'amarujala-breaking', author: 'PTI', title: 'Repo rate on hold', description: PTI_TEXT },
    ], { owners });
    assert.deepEqual(credited.voices, ['wire:pti'], 'a copy of credited wire text takes the agency name');

    const sameTitle = independence([
        { sourceId: 'ndtv-top', title: 'Six killed as bus rams vehicles in south Delhi', description: '' },
        { sourceId: 'bbc-hindi', title: 'Six killed as bus rams vehicles in south Delhi!', description: '' },
    ], { owners });
    assert.equal(sameTitle.independentSources, 1);

    const shortTitle = independence([
        { sourceId: 'ndtv-top', title: 'Live updates', description: '' },
        { sourceId: 'bbc-hindi', title: 'Live updates', description: '' },
    ], { owners });
    assert.equal(shortTitle.independentSources, 2, 'short generic titles are not copies');
});

test('independence: unknown sources fall back to their own id', () => {
    const r = independence([
        { sourceId: 'gone-feed', title: 'A', description: '' },
        { sourceName: 'User Paper', title: 'B', description: '' },
        { sourceId: 'bbc-hindi', title: 'C', description: '' },
        { sourceId: 'bbc-tamil', title: 'D', description: '' },
    ], { owners });
    assert.deepEqual(r.voices, ['bbc', 'source:User Paper', 'source:gone-feed']);
});

test('summarizeStory: stores independent voices', () => {
    const s = summarizeStory([
        { _id: 1, title: 'A', sourceName: 'TOI', sourceId: 'toi-top', lang: 'en', publishedAt: '2026-12-22T01:00:00Z' },
        { _id: 2, title: 'B', sourceName: 'ET', sourceId: 'et-top', lang: 'en', publishedAt: '2026-12-22T02:00:00Z' },
    ], new Date('2026-12-22T03:00:00Z'), { owners });
    assert.equal(s.sourceCount, 2);
    assert.equal(s.independentSources, 1);
    assert.deepEqual(s.voices, ['times-group']);
});

test('config: every source has an owner and sister outlets share one', () => {
    const configs = loadSourceConfigs();
    const map = ownerMap(configs);
    assert.ok(configs.every((c) => c.owner), 'owner on every source');
    assert.equal(map.get('toi-top'), map.get('et-top'));
    assert.equal(map.get('hindustantimes-india'), map.get('livemint-news'));
    assert.equal(map.get('thehindu-national'), map.get('businessline'));
    const bbc = new Set(configs.filter((c) => c.id.startsWith('bbc-')).map((c) => c.owner));
    assert.deepEqual([...bbc], ['bbc']);
    assert.notEqual(map.get('toi-top'), map.get('hindustantimes-india'));
});

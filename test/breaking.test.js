const test = require('node:test');
const assert = require('node:assert/strict');
const { sendBreaking, isBreaking, userLangs, cardFor, readBreakingConfig } = require('../src/modules/notify/breaking');
const { runNotifications } = require('../jobs/notify');

const NOW = new Date('2026-12-22T06:30:00Z'); // 12:00 IST, outside quiet hours
const HOUR = 3600e3;
const CFG = { minSources: 5, minVelocity: 0.8, maxAgeHours: 8, perDay: 3, perRun: 1, minCredibility: 70 };

test('readBreakingConfig: defaults and env overrides', () => {
    assert.deepEqual(readBreakingConfig({}), CFG);
    assert.equal(readBreakingConfig({ BREAKING_MIN_SOURCES: '4' }).minSources, 4);
    assert.equal(readBreakingConfig({ BREAKING_MIN_SOURCES: '' }).minSources, 5);
});

test('isBreaking: needs spread, speed, freshness, and not sent before', () => {
    const s = { sourceCount: 6, velocity: 1, firstSeen: new Date(NOW - 2 * HOUR) };
    assert.equal(isBreaking(s, CFG, NOW), true);
    assert.equal(isBreaking({ ...s, sourceCount: 4 }, CFG, NOW), false);
    assert.equal(isBreaking({ ...s, velocity: 0.5 }, CFG, NOW), false);
    assert.equal(isBreaking({ ...s, firstSeen: new Date(NOW - 20 * HOUR) }, CFG, NOW), false);
    assert.equal(isBreaking({ ...s, breakingAt: NOW }, CFG, NOW), false);
});

test('userLangs and cardFor: chosen languages first, else device language + English', () => {
    assert.deepEqual(userLangs({ prefs: { langs: ['hi'] } }, [{ lang: 'ta' }]), ['hi']);
    assert.deepEqual(userLangs(null, [{ lang: 'ta' }]), ['ta', 'en']);
    const arts = [
        { _id: 1, lang: 'en', urlToImage: 'x', trust: 1 },
        { _id: 2, lang: 'hi', urlToImage: '', trust: 1 },
        { _id: 3, lang: 'hi', urlToImage: 'y', trust: 0.5 },
    ];
    assert.equal(cardFor(arts, ['hi', 'en'])._id, 3);
    assert.equal(cardFor(arts, ['ta']), null);
});

function query(result) {
    const q = { sort: () => q, limit: () => q, select: () => q, lean: async () => result };
    return q;
}

function world({ stories, articles, devices, profiles = [], settings = [], logs = [] }) {
    const sent = [];
    const state = { stories, logs };
    const m = {
        Story: {
            countDocuments: async (q) => state.stories.filter((s) => s.breakingAt && s.breakingAt >= q.breakingAt.$gte).length,
            find: () => query(state.stories.filter((s) => !s.breakingAt)),
            findOneAndUpdate: async (q, u) => {
                const s = state.stories.find((x) => x._id === q._id && !x.breakingAt);
                if (!s) return null;
                Object.assign(s, u.$set);
                return s;
            },
        },
        Article: { find: (q) => query(articles.filter((a) => a.storyId === q.storyId)) },
        Device: {
            find: (q) => query(devices.filter((d) => !q.userId || String(d.userId) === String(q.userId))),
            deleteMany: async () => {},
        },
        Profile: { find: () => query(profiles) },
        Settings: { find: () => query(settings), findById: () => query(null) },
        Notification: {
            exists: async (q) => state.logs.some((l) => l.userId === q.userId && l.type === q.type && l.key === q.key),
            countDocuments: async () => 0,
            create: async (d) => { const x = { _id: `n${state.logs.length}`, ...d }; state.logs.push(x); return x; },
            updateOne: async () => {},
            deleteOne: async () => {},
        },
    };
    const pusher = { enabled: true, send: async (token, msg) => { sent.push({ token, msg }); return { ok: true }; } };
    return { m, pusher, sent, state };
}

const story = () => ({ _id: 's1', title: 'Big event', category: 'politics', sourceCount: 6, velocity: 1.2, firstSeen: new Date(NOW - HOUR) });
const articles = [
    { _id: 'a-en', storyId: 's1', lang: 'en', title: 'Big event happens', description: 'Details', url: 'https://e/1', urlToImage: 'https://i/1', sourceName: 'NDTV' },
    { _id: 'a-hi', storyId: 's1', lang: 'hi', title: 'बड़ी घटना', description: 'विवरण', url: 'https://h/1', urlToImage: 'https://i/2', sourceName: 'BBC Hindi' },
];

test('sendBreaking: once per story, in each reader\'s language, respecting mutes and toggles', async () => {
    const w = world({
        stories: [story()],
        articles,
        devices: [
            { userId: 'en-user', token: 't1', lang: 'en' },
            { userId: 'hi-user', token: 't2', lang: 'hi' },
            { userId: 'ta-user', token: 't3', lang: 'ta' },
            { userId: 'muted', token: 't4', lang: 'en' },
            { userId: 'off', token: 't5', lang: 'en' },
        ],
        profiles: [
            { _id: 'hi-user', prefs: { langs: ['hi'] } },
            { _id: 'ta-user', prefs: { langs: ['ta'] } },
            { _id: 'muted', mutedCategories: ['politics'] },
        ],
        settings: [{ _id: 'off', breaking: false }],
    });
    const out = await sendBreaking({ now: NOW, cfg: CFG, pusher: w.pusher, m: w.m });
    assert.equal(out.stories, 1);
    assert.deepEqual(out.results.s1, { sent: 2, other_language: 1, muted: 1, disabled: 1 });
    const byToken = Object.fromEntries(w.sent.map((s) => [s.token, s.msg]));
    assert.equal(byToken.t1.title, 'Big event happens');
    assert.equal(byToken.t2.title, 'बड़ी घटना');
    assert.equal(byToken.t2.data.articleId, 'a-hi');
    assert.equal(byToken.t2.data.route, 'article');
    assert.ok(w.state.stories[0].breakingAt);

    const again = await sendBreaking({ now: NOW, cfg: CFG, pusher: w.pusher, m: w.m });
    assert.equal(again.stories, 0);
    assert.equal(w.sent.length, 2);
});

test('sendBreaking: global daily cap', async () => {
    const sent = [1, 2, 3].map((i) => ({ _id: `old${i}`, breakingAt: new Date(NOW - i * HOUR) }));
    const w = world({ stories: [...sent, story()], articles, devices: [{ userId: 'u', token: 't', lang: 'en' }] });
    const out = await sendBreaking({ now: NOW, cfg: CFG, pusher: w.pusher, m: w.m });
    assert.equal(out.reason, 'daily cap');
    assert.equal(w.sent.length, 0);
});

test('runNotifications is a no-op when push is disabled', async () => {
    assert.deepEqual(await runNotifications({ pusher: { enabled: false }, m: {} }), { skipped: 'push disabled' });
});

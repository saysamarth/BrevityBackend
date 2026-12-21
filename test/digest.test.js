const test = require('node:test');
const assert = require('node:assert/strict');
const { sendDigests, isDigestTime, pickForUser, digestPayload } = require('../src/modules/notify/digest');
const { withDefaults } = require('../src/modules/notify/settings');

const HOUR = 3600e3;
const AT_8_30_IST = new Date('2026-12-22T03:00:00Z');

test('isDigestTime: from the chosen local hour, for 3 hours (late cron runs)', () => {
    const s = withDefaults(null); // 08:00 IST
    assert.equal(isDigestTime(s, AT_8_30_IST), true);
    assert.equal(isDigestTime(s, new Date('2026-12-22T05:20:00Z')), true); // 10:50 IST
    assert.equal(isDigestTime(s, new Date('2026-12-22T05:40:00Z')), false); // 11:10 IST
    assert.equal(isDigestTime(s, new Date('2026-12-22T02:00:00Z')), false); // 07:30 IST
    assert.equal(isDigestTime({ ...s, digestHour: 23 }, new Date('2026-12-22T19:00:00Z')), true); // 00:30 IST wraps
});

const stories = [
    { _id: 's-pol', category: 'politics', sourceCount: 8, velocity: 0, lastSeen: AT_8_30_IST },
    { _id: 's-spo', category: 'sports', sourceCount: 4, velocity: 0, lastSeen: AT_8_30_IST },
    { _id: 's-biz', category: 'business', sourceCount: 5, velocity: 0, lastSeen: AT_8_30_IST },
    { _id: 's-sci', category: 'science', sourceCount: 3, velocity: 0, lastSeen: AT_8_30_IST },
    { _id: 's-hi', category: 'health', sourceCount: 6, velocity: 0, lastSeen: AT_8_30_IST },
];
const art = (storyId, lang, title, sourceName = 'X') => ({ _id: `${storyId}-${lang}`, storyId, lang, title, sourceName, urlToImage: 'https://i' });
const members = [
    art('s-pol', 'en', 'Parliament'), art('s-spo', 'en', 'Cricket'), art('s-biz', 'en', 'Markets', 'Mint'),
    art('s-sci', 'en', 'ISRO'), art('s-hi', 'hi', 'स्वास्थ्य'),
];
const byStory = new Map(stories.map((s) => [s._id, members.filter((a) => a.storyId === s._id)]));

test('pickForUser: language filter, affinity boost, mutes and hidden sources', () => {
    const en = pickForUser({ stories, membersByStory: byStory, profile: null, langs: ['en'], now: AT_8_30_IST });
    assert.deepEqual(en.map((c) => c.title), ['Parliament', 'Markets', 'Cricket', 'ISRO']);
    const fan = pickForUser({
        stories, membersByStory: byStory, langs: ['en'], now: AT_8_30_IST,
        profile: { categoryAff: [{ k: 'sports', v: 5 }], mutedCategories: ['politics'], hiddenSources: ['Mint'] },
    });
    assert.deepEqual(fan.map((c) => c.title), ['Cricket', 'ISRO']);
});

test('digestPayload: localized title, three headlines, opens For You', () => {
    const cards = [{ title: 'A' }, { title: 'B', urlToImage: 'https://i/b' }, { title: 'C' }, { title: 'D' }];
    const p = digestPayload(cards, 'hi');
    assert.equal(p.title, 'आपकी ब्रीफ़िंग: 4 बड़ी खबरें');
    assert.equal(p.body, '• A\n• B\n• C');
    assert.equal(p.image, 'https://i/b');
    assert.deepEqual(p.data, { route: 'for_you' });
    assert.equal(digestPayload(cards, 'ta').title, 'Your briefing: 4 top stories');
});

function q(result) {
    const x = { sort: () => x, limit: () => x, select: () => x, lean: async () => result };
    return x;
}

test('sendDigests: only users whose hour it is, once per local day', async () => {
    const logs = [];
    const sent = [];
    const m = {
        Story: { find: () => q(stories) },
        Article: { find: () => q(members) },
        Device: { find: (f) => q([{ userId: 'due', token: 't1', lang: 'en' }, { userId: 'later', token: 't2', lang: 'en' }, { userId: 'off', token: 't3', lang: 'en' }].filter((d) => !f.userId || d.userId === f.userId)), deleteMany: async () => {} },
        Settings: { find: () => q([{ _id: 'later', digestHour: 18 }, { _id: 'off', digest: false }]) },
        Profile: { find: () => q([]) },
        Notification: {
            exists: async (f) => logs.some((l) => l.userId === f.userId && l.type === f.type && l.key === f.key),
            countDocuments: async () => 0,
            create: async (d) => { logs.push({ _id: `n${logs.length}`, ...d }); return logs.at(-1); },
            updateOne: async () => {},
            deleteOne: async () => {},
        },
    };
    const pusher = { enabled: true, send: async (token, msg) => { sent.push({ token, msg }); return { ok: true }; } };
    const out = await sendDigests({ now: AT_8_30_IST, cfg: { perRun: 10 }, pusher, m });
    assert.deepEqual(out, { users: 1, results: { sent: 1 } });
    assert.equal(sent[0].token, 't1');
    assert.equal(logs[0].key, '2026-12-22');
    const again = await sendDigests({ now: new Date(AT_8_30_IST.getTime() + HOUR), cfg: { perRun: 10 }, pusher, m });
    assert.deepEqual(again.results, { duplicate: 1 });
});

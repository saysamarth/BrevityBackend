const test = require('node:test');
const assert = require('node:assert/strict');
const { planUpdates, updatePayload, sendStoryUpdates } = require('../src/modules/notify/storyUpdates');

const T = (h) => new Date(Date.UTC(2026, 11, 22, h));

test('planUpdates: only coverage newer than the user\'s engagement, not the article itself', () => {
    const members = [{ _id: 'a1', storyId: 's' }, { _id: 'a2', storyId: 's' }, { _id: 'a3', storyId: 's' }, { _id: 'b1', storyId: 't' }];
    const fresh = [
        { _id: 'a2', storyId: 's', publishedAt: T(5) },
        { _id: 'a3', storyId: 's', publishedAt: T(9) },
        { _id: 'b1', storyId: 't', publishedAt: T(9) },
    ];
    const events = [
        { userId: 'u', articleId: 'a1', at: T(6) }, // followed story s at 06:00
        { userId: 'v', articleId: 'a3', at: T(10) }, // engaged with the newest article itself
        { userId: 'w', articleId: 'zz', at: T(1) }, // article not in any fresh story
    ];
    const plans = planUpdates({ fresh, members, events });
    assert.deepEqual(plans.map((p) => [p.userId, p.storyId, p.articles.map((a) => a._id)]), [['u', 's', ['a3']]]);
});

test('updatePayload: localized, opens the new article', () => {
    const p = updatePayload({ _id: 'a3', storyId: 's', title: 'Court verdict', sourceName: 'NDTV', url: 'https://n/3' }, 'en');
    assert.equal(p.title, 'Update: Court verdict');
    assert.equal(p.body, 'NDTV · new on a story you followed');
    assert.deepEqual(p.data, { route: 'article', articleId: 'a3', storyId: 's', url: 'https://n/3' });
    assert.equal(updatePayload({ _id: 1, storyId: 2, title: 'X', sourceName: 'BBC' }, 'hi').title, 'अपडेट: X');
});

function q(result) {
    const x = { sort: () => x, limit: () => x, select: () => x, lean: async () => result };
    return x;
}

test('sendStoryUpdates: one push per story per day', async () => {
    const now = T(10);
    const fresh = [{ _id: 'a3', storyId: 's', lang: 'en', title: 'New angle', sourceName: 'NDTV', publishedAt: T(9) }];
    const logs = [];
    const sent = [];
    const m = {
        Article: { find: (f) => q(f.ingestedAt ? fresh : [{ _id: 'a1', storyId: 's' }, { _id: 'a3', storyId: 's' }]) },
        Event: { find: () => q([{ userId: 'u', articleId: 'a1', at: T(6) }]) },
        Device: { find: () => q([{ userId: 'u', token: 't', lang: 'en' }]), deleteMany: async () => {} },
        Profile: { find: () => q([]) },
        Settings: { find: () => q([]) },
        Notification: {
            exists: async (f) => logs.some((l) => l.key === f.key && l.type === f.type),
            countDocuments: async () => 0,
            create: async (d) => { logs.push({ _id: 'n', ...d }); return logs.at(-1); },
            updateOne: async () => {},
            deleteOne: async () => {},
        },
    };
    const pusher = { enabled: true, send: async (token, msg) => { sent.push(msg); return { ok: true }; } };
    const cfg = { lookbackHours: 3, followDays: 7, perRun: 10 };
    assert.deepEqual((await sendStoryUpdates({ now, cfg, pusher, m })).results, { sent: 1 });
    assert.equal(sent[0].data.articleId, 'a3');
    assert.equal(logs[0].key, 's:2026-12-22');
    assert.deepEqual((await sendStoryUpdates({ now, cfg, pusher, m })).results, { duplicate: 1 });
});

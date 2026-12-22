const test = require('node:test');
const assert = require('node:assert/strict');
const { planCorrections, correctionPayload, verdictReason, sendCorrections } = require('../src/modules/notify/corrections');

const T = (h) => new Date(Date.UTC(2026, 11, 22, h));
const falseStory = (id, at = T(8), reasons) => ({
    _id: id,
    title: 'Viral video shows…',
    verification: {
        score: 2, label: 'false', level: 'factcheck', checkedAt: at,
        reasons: reasons || [{ code: 'factcheck_false', params: { publisher: 'BOOM' }, text: 'Rated false by BOOM' }],
    },
});

function withEnv(env, fn) {
    const saved = {};
    for (const k of Object.keys(env)) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
    return Promise.resolve(fn()).finally(() => { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
}

test('planCorrections: readers who saw it before the verdict, once per story, latest article seen', () => {
    const stories = [falseStory('s')];
    const members = [{ _id: 'a1', storyId: 's', title: 'A1' }, { _id: 'a2', storyId: 's', title: 'A2' }];
    const events = [
        { userId: 'u', articleId: 'a1', at: T(5) },
        { userId: 'u', articleId: 'a2', at: T(6) },
        { userId: 'v', articleId: 'a1', at: T(9) }, // after the verdict: already sees "Rated false" in the app
        { userId: 'w', articleId: 'zz', at: T(5) },
    ];
    const plans = planCorrections({ stories, members, events });
    assert.deepEqual(plans.map((p) => [p.userId, p.article._id]), [['u', 'a2']]);
});

test('verdictReason: the reviewer verdict wins over a fact-check', () => {
    assert.equal(verdictReason({ reasons: [{ code: 'factcheck_false' }, { code: 'review_false' }] }).code, 'review_false');
    assert.equal(verdictReason({ reasons: [{ code: 'source' }] }), null);
});

test('correctionPayload: localized, names who rated it, opens the article read', () => {
    const story = falseStory('s');
    const en = correctionPayload({ story, article: { _id: 'a2', title: 'Old clip passed off as new' }, lang: 'en' });
    assert.equal(en.title, 'Correction: Old clip passed off as new');
    assert.equal(en.body, 'Rated false by BOOM. Tap to see how we checked.');
    assert.deepEqual(en.data, { route: 'article', articleId: 'a2', storyId: 's', reason: 'correction' });
    const hi = correctionPayload({ story, article: { _id: 'a2', title: 'पुराना वीडियो' }, lang: 'hi' });
    assert.equal(hi.title, 'सुधार: पुराना वीडियो');
    assert.equal(hi.body, 'BOOM ने गलत बताया। देखें हमने कैसे जाँचा।');
    const team = correctionPayload({ story: falseStory('s', T(8), [{ code: 'review_false', params: {}, text: 'Rated false by the BlyFt team' }]), article: { _id: 'a' }, lang: 'en' });
    assert.equal(team.title, 'Correction: Viral video shows…');
    assert.equal(team.body, 'Rated false by the BlyFt team. Tap to see how we checked.');
});

function q(result) {
    const x = { sort: () => x, limit: () => x, select: () => x, lean: async () => result };
    return x;
}

function fakeModels({ capReached = false } = {}) {
    const logs = [];
    return {
        logs,
        m: {
            Story: { find: () => q([falseStory('s')]) },
            Article: { find: () => q([{ _id: 'a1', storyId: 's', title: 'Claim', lang: 'en' }]) },
            Event: { find: () => q([{ userId: 'u', articleId: 'a1', at: T(5) }]) },
            Device: { find: () => q([{ userId: 'u', token: 't', lang: 'en' }]), deleteMany: async () => {} },
            Profile: { find: () => q([]) },
            Settings: { find: () => q([]) },
            Notification: {
                exists: async (f) => logs.some((l) => l.key === f.key && l.type === f.type),
                countDocuments: async () => (capReached ? 99 : 0),
                create: async (d) => { logs.push({ _id: 'n', ...d }); return logs.at(-1); },
                updateOne: async () => {},
                deleteOne: async () => {},
            },
        },
    };
}

test('sendCorrections: sends once per story, ignores the daily cap, off in shadow mode', async () => {
    const pusher = { enabled: true, send: async () => ({ ok: true }) };
    const cfg = { lookbackHours: 48, seenDays: 14, perRun: 10 };
    const now = T(10);

    await withEnv({ VERIFY_SHOW: undefined, VERIFY_ENFORCE: undefined }, async () => {
        const f = fakeModels();
        assert.deepEqual(await sendCorrections({ now, cfg, pusher, m: f.m }), { skipped: 'scores not shown' });
    });

    await withEnv({ VERIFY_SHOW: 'true', VERIFY_ENFORCE: undefined }, async () => {
        const f = fakeModels({ capReached: true });
        assert.deepEqual((await sendCorrections({ now, cfg, pusher, m: f.m })).results, { sent: 1 });
        assert.equal(f.logs[0].type, 'correction');
        assert.equal(f.logs[0].key, 's');
        assert.deepEqual((await sendCorrections({ now, cfg, pusher, m: f.m })).results, { duplicate: 1 });
    });
});

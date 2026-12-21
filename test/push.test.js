const test = require('node:test');
const assert = require('node:assert/strict');
const { createFcm, loadServiceAccount, buildMessage, isInvalidToken } = require('../src/providers/push/fcm');
const { getPusher } = require('../src/providers/push');
const { sendToUser, tally } = require('../src/modules/notify/notify.service');

const SA = { client_email: 'x@y.iam.gserviceaccount.com', private_key: 'k', project_id: 'blyft-test' };

test('loadServiceAccount: raw JSON, base64 JSON, or null', () => {
    assert.equal(loadServiceAccount(JSON.stringify(SA)).project_id, 'blyft-test');
    assert.equal(loadServiceAccount(Buffer.from(JSON.stringify(SA)).toString('base64')).project_id, 'blyft-test');
    assert.equal(loadServiceAccount(''), null);
    assert.equal(loadServiceAccount('not json'), null);
    assert.equal(loadServiceAccount(JSON.stringify({ a: 1 })), null);
});

test('getPusher is a disabled no-op without credentials', async () => {
    const p = getPusher({});
    assert.equal(p.enabled, false);
    assert.equal((await p.send('t', {})).ok, false);
});

test('buildMessage: string data, Android channel, image', () => {
    const m = buildMessage('tok', { title: 'T', body: 'B', image: 'https://i/x.jpg', data: { n: 1, skip: undefined }, collapseKey: 'breaking:s1' });
    assert.equal(m.token, 'tok');
    assert.deepEqual(m.data, { n: '1' });
    assert.equal(m.android.notification.channel_id, 'blyft_news');
    assert.equal(m.android.collapse_key, 'breaking:s1');
    assert.equal(m.notification.image, 'https://i/x.jpg');
});

test('isInvalidToken recognises dead tokens only', () => {
    const err = (status, errorCode, message = '') => ({ response: { status, data: { error: { message, details: errorCode ? [{ errorCode }] : [] } } } });
    assert.equal(isInvalidToken(err(404, 'UNREGISTERED')), true);
    assert.equal(isInvalidToken(err(400, 'INVALID_ARGUMENT', 'The registration token is not a valid FCM registration token')), true);
    assert.equal(isInvalidToken(err(400, 'INVALID_ARGUMENT', 'Invalid JSON payload')), false);
    assert.equal(isInvalidToken(err(500)), false);
});

test('createFcm posts v1 messages with a bearer token and retries 5xx once', async () => {
    const calls = [];
    let fail = 1;
    const http = {
        async post(url, body, opts) {
            calls.push({ url, body, auth: opts.headers.Authorization });
            if (fail-- > 0) throw { response: { status: 503, data: { error: { message: 'busy' } } } };
        },
    };
    const fcm = createFcm({ serviceAccount: SA, http, auth: { getAccessToken: async () => ({ token: 'AT' }) } });
    const r = await fcm.send('tok', { title: 'T', body: 'B' });
    assert.deepEqual(r, { ok: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://fcm.googleapis.com/v1/projects/blyft-test/messages:send');
    assert.equal(calls[0].auth, 'Bearer AT');
    assert.equal(calls[0].body.message.token, 'tok');
});

// ---- sendToUser with in-memory models ----

function fakeModels({ settings = null, devices = [], logs = [] } = {}) {
    const state = { devices: [...devices], logs: [...logs], nextId: 1 };
    const lean = (v) => ({ lean: async () => v });
    const match = (doc, q) => Object.entries(q).every(([k, v]) => {
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('$ne' in v) return doc[k] !== v.$ne;
            if ('$gte' in v) return doc[k] >= v.$gte;
            if ('$in' in v) return v.$in.includes(doc[k]);
        }
        return String(doc[k]) === String(v);
    });
    return {
        state,
        Settings: { findById: () => lean(settings) },
        Device: {
            find: (q) => lean(state.devices.filter((d) => match(d, q))),
            deleteMany: async (q) => { state.devices = state.devices.filter((d) => !match(d, q)); },
        },
        Notification: {
            exists: async (q) => state.logs.some((l) => match(l, q)),
            countDocuments: async (q) => state.logs.filter((l) => match(l, q)).length,
            create: async (doc) => { const d = { _id: `n${state.nextId++}`, ...doc }; state.logs.push(d); return d; },
            updateOne: async (q, u) => { const d = state.logs.find((l) => match(l, q)); if (d) Object.assign(d, u.$set); },
            deleteOne: async (q) => { state.logs = state.logs.filter((l) => !match(l, q)); },
        },
    };
}

const DAYTIME = new Date('2026-12-22T06:30:00Z'); // 12:00 IST
const NIGHT = new Date('2026-12-22T18:30:00Z'); // 00:00 IST

function recordingPusher(result = () => ({ ok: true })) {
    const sent = [];
    return { sent, enabled: true, send: async (token, msg) => { sent.push({ token, msg }); return result(token); } };
}

test('sendToUser: sends to every device, logs it, passes the notification id', async () => {
    const m = fakeModels({ devices: [{ userId: 'u', token: 'a' }, { userId: 'u', token: 'b' }, { userId: 'v', token: 'c' }] });
    const pusher = recordingPusher();
    const r = await sendToUser({ userId: 'u', type: 'breaking', key: 's1', title: 'T', body: 'B', data: { articleId: 'x' }, now: DAYTIME, pusher, m });
    assert.equal(r.status, 'sent');
    assert.equal(r.delivered, 2);
    assert.deepEqual(pusher.sent.map((s) => s.token), ['a', 'b']);
    assert.equal(pusher.sent[0].msg.data.notificationId, r.id);
    assert.equal(pusher.sent[0].msg.data.type, 'breaking');
    assert.equal(m.state.logs[0].devices, 2);
});

test('sendToUser: toggle off, quiet hours, duplicate key, daily cap', async () => {
    const pusher = recordingPusher();
    const dev = [{ userId: 'u', token: 'a' }];
    assert.equal((await sendToUser({ userId: 'u', type: 'breaking', now: DAYTIME, pusher, m: fakeModels({ settings: { breaking: false }, devices: dev }) })).status, 'disabled');
    assert.equal((await sendToUser({ userId: 'u', type: 'breaking', now: NIGHT, pusher, m: fakeModels({ devices: dev }) })).status, 'quiet');
    assert.equal((await sendToUser({ userId: 'u', type: 'test', now: NIGHT, ignoreQuietHours: true, pusher, m: fakeModels({ devices: dev }) })).status, 'sent');
    const dup = fakeModels({ devices: dev, logs: [{ userId: 'u', type: 'breaking', key: 's1', sentAt: DAYTIME }] });
    assert.equal((await sendToUser({ userId: 'u', type: 'breaking', key: 's1', now: DAYTIME, pusher, m: dup })).status, 'duplicate');
    const logs = [1, 2, 3, 4].map((i) => ({ userId: 'u', type: 'digest', key: `d${i}`, sentAt: new Date(DAYTIME.getTime() - i * 60e3) }));
    assert.equal((await sendToUser({ userId: 'u', type: 'breaking', key: 's2', now: DAYTIME, pusher, m: fakeModels({ devices: dev, logs }) })).status, 'cap');
    // Yesterday's (local) notifications don't count.
    const old = logs.map((l) => ({ ...l, sentAt: new Date('2026-12-21T12:00:00Z') }));
    assert.equal((await sendToUser({ userId: 'u', type: 'breaking', key: 's2', now: DAYTIME, pusher, m: fakeModels({ devices: dev, logs: old }) })).status, 'sent');
    assert.equal((await sendToUser({ userId: 'u', type: 'breaking', now: DAYTIME, pusher, m: fakeModels() })).status, 'no_device');
});

test('sendToUser: dead tokens are removed; undelivered sends leave no log', async () => {
    const m = fakeModels({ devices: [{ userId: 'u', token: 'dead' }, { userId: 'u', token: 'down' }] });
    const pusher = recordingPusher((t) => (t === 'dead' ? { ok: false, invalidToken: true } : { ok: false, error: '503: busy' }));
    const r = await sendToUser({ userId: 'u', type: 'breaking', key: 's1', now: DAYTIME, pusher, m });
    assert.equal(r.status, 'failed');
    assert.equal(r.removedDevices, 1);
    assert.deepEqual(m.state.devices.map((d) => d.token), ['down']);
    assert.equal(m.state.logs.length, 0);
    assert.deepEqual(tally([r, { status: 'sent' }, { status: 'sent' }]), { failed: 1, sent: 2 });
});

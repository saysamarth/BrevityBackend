const test = require('node:test');
const assert = require('node:assert/strict');
const { createGroundedSearch, getSearchProvider, parseReply, groundingSources } = require('../src/providers/search/geminiGrounded');
const { groundedPending } = require('../src/modules/verify/grounded');
const { scoreStory, inputsHash } = require('../src/modules/verify/score');
const { groundedStep } = require('../jobs/ingest');

const NOW = new Date('2026-12-22T12:00:00Z');
const q = (v) => { const c = { select: () => c, sort: () => c, limit: () => c, lean: async () => v, then: (f) => Promise.resolve(v).then(f) }; return c; };

test('parseReply: strict two-line format, anything else is not_found', () => {
    assert.deepEqual(parseReply('VERDICT: SUPPORTED\nNOTE: PTI and the state police confirm it.'), { verdict: 'supported', note: 'PTI and the state police confirm it.' });
    assert.equal(parseReply('verdict: contradicted\nnote: x').verdict, 'contradicted');
    assert.equal(parseReply('I think it is true').verdict, 'not_found');
    assert.equal(parseReply('').verdict, 'not_found');
});

test('groundingSources: web chunks only, capped', () => {
    const c = { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://a', title: 'a.com' } }, { retrievedContext: {} }, ...Array(9).fill({ web: { uri: 'https://b', title: 'b' } })] } };
    const s = groundingSources(c);
    assert.equal(s.length, 5);
    assert.deepEqual(s[0], { url: 'https://a', title: 'a.com' });
});

test('provider: off by default, sends the search tool, ungrounded answers count as not_found', async () => {
    assert.equal(getSearchProvider({ GEMINI_API_KEY: 'k' }).enabled, false);
    assert.equal(getSearchProvider({ GEMINI_API_KEY: 'k', GROUNDED_CHECK: 'true' }).enabled, true);
    let body;
    const reply = (chunks) => ({ post: async (url, b) => { body = b; return { data: { candidates: [{ content: { parts: [{ text: 'VERDICT: SUPPORTED\nNOTE: yes' }] }, groundingMetadata: { groundingChunks: chunks } }] } }; } });
    const p = createGroundedSearch({ apiKey: 'k', http: reply([{ web: { uri: 'https://x', title: 'x.com' } }]) });
    const r = await p.check({ claim: 'Bridge collapsed in Patna', source: 'Oneindia' });
    assert.deepEqual(body.tools, [{ google_search: {} }]);
    assert.equal(r.verdict, 'supported');
    const bare = createGroundedSearch({ apiKey: 'k', http: reply([]) });
    assert.equal((await bare.check({ claim: 'c' })).verdict, 'not_found');
});

test('provider: a refused call (no free grounding, quota) switches it off for the run', async () => {
    const http = { post: async () => { const e = new Error('x'); e.response = { status: 429 }; throw e; } };
    const p = createGroundedSearch({ apiKey: 'k', http });
    await assert.rejects(p.check({ claim: 'c' }), /unavailable \(429\)/);
    assert.equal(p.enabled, false);
    assert.equal(await p.check({ claim: 'c' }), null);
});

test('groundedPending: checks serious single-source stories once per claim set, stops when refused', async () => {
    const stories = [
        { _id: 's1', title: 'T1', claimCheck: { hash: 'h1', stakes: 'high', claims: [{ text: 'c1' }] } },
        { _id: 's2', title: 'T2', claimCheck: { hash: 'h2', stakes: 'high', claims: [{ text: 'c2' }] }, grounded: { hash: 'h2' } }, // already checked
        { _id: 's3', title: 'T3', claimCheck: { hash: 'h3', stakes: 'high', claims: [{ text: 'c3' }] } },
    ];
    const updates = [];
    const Story = { find: () => q(stories), updateOne: async (f, u) => updates.push([f._id, u.$set.grounded]) };
    const Article = { findOne: () => q({ title: 'Lead', sourceName: 'Oneindia', publishedAt: NOW }) };
    let n = 0;
    const search = { enabled: true, check: async () => { if (++n > 1) throw new Error('grounded search unavailable (429)'); return { verdict: 'contradicted', note: 'Police deny it', sources: [{ url: 'https://p', title: 'p' }] }; } };
    const r = await groundedPending({ Article, Story, now: NOW, allowance: 5, search });
    assert.equal(r.candidates, 2);
    assert.equal(r.checked, 1);
    assert.equal(r.calls, 2);
    assert.match(r.stopped, /429/);
    assert.equal(updates[0][0], 's1');
    assert.equal(updates[0][1].hash, 'h1');
    assert.deepEqual(await groundedPending({ Article, Story, now: NOW, allowance: 5, search: { enabled: false } }), { skipped: 'disabled' });
    assert.deepEqual(await groundedPending({ Article, Story, now: NOW, allowance: 0, search: { enabled: true } }), { skipped: 'no allowance' });
});

test('groundedStep: budgets calls under the grounded quota', async () => {
    const used = {};
    const usage = { getUsage: async () => 0, addUsage: async (k, n) => { used[k] = n; } };
    const cfg = { groundedDailyBudget: 20, groundedPerRunCap: 3, intervalMin: 30 };
    const r = await groundedStep({ Article: {}, cfg, now: NOW, usage, check: async ({ allowance }) => ({ calls: Math.min(2, allowance), checked: 2 }) });
    assert.ok(r.allowance >= 1 && r.allowance <= 3);
    assert.equal(used.grounded, 2);
});

test('score: web support lifts a serious single-source story and drops the unconfirmed penalty; contradiction lowers it within the floor', () => {
    const owners = new Map([['x', 'oneindia']]);
    const members = [{ _id: 'a', sourceId: 'x', sourceName: 'Oneindia', trust: 0.55 }];
    const base = { firstSeen: new Date(NOW - 10 * 3600e3), claimCheck: { hash: 'h', stakes: 'high', claims: [{ text: 'c', supports: ['a'], contradicts: [] }] } };
    const plain = scoreStory(base, members, { now: NOW, owners });
    assert.ok(plain.reasons.some((r) => r.code === 'unconfirmed'));
    const supported = scoreStory({ ...base, grounded: { hash: 'h', verdict: 'supported', sources: [{ url: 'https://p' }] } }, members, { now: NOW, owners });
    assert.ok(!supported.reasons.some((r) => r.code === 'unconfirmed'));
    assert.equal(supported.reasons.find((r) => r.code === 'web_supported').url, 'https://p');
    assert.equal(supported.score, plain.score + 10 + 8);
    const contradicted = scoreStory({ ...base, grounded: { hash: 'h', verdict: 'contradicted', note: 'Police deny it' } }, members, { now: NOW, owners });
    assert.equal(contradicted.score, Math.max(20, plain.score - 15));
    assert.ok(contradicted.score >= 20, 'never below the AI-only floor');
    // A check of an older claim set is ignored.
    const stale = scoreStory({ ...base, grounded: { hash: 'old', verdict: 'supported' } }, members, { now: NOW, owners });
    assert.equal(stale.score, plain.score);
    assert.notEqual(inputsHash(base, { now: NOW }), inputsHash({ ...base, grounded: { at: NOW } }, { now: NOW }));
});

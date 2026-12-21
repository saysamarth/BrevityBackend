const test = require('node:test');
const assert = require('node:assert/strict');
const { buildMessages, parseAnswer, citedNumbers, createMarkerFilter, systemPrompt, renderSources, FOLLOWUP_MARKER } = require('../src/modules/chat/prompt');
const { answerTurn, checkLimits, toCitations } = require('../src/modules/chat/chat.service');
const { cleanArticle } = require('../src/modules/chat/chat.controller');

const SOURCES = [
    { articleId: 'a1', title: 'Bus crash in Delhi', sourceName: 'NDTV', url: 'https://n/1', publishedAt: '2026-12-21T10:00:00Z', description: 'Six dead', content: 'Six people died when a DTC bus…' },
    { articleId: 'a2', title: 'Brake failure suspected', sourceName: 'TOI', url: 'https://t/2', publishedAt: '2026-12-21T11:00:00Z', description: 'Probe begins' },
];

test('buildMessages: sources first, role-tagged history in order, question last', () => {
    const msgs = buildMessages({
        sources: SOURCES,
        history: [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }],
        question: 'q2',
    });
    assert.match(msgs[0].content, /\[1\] NDTV \(2026-12-21\): Bus crash in Delhi/);
    assert.match(msgs[0].content, /\[2\] TOI/);
    assert.deepEqual(msgs.slice(2).map((m) => [m.role, m.content]), [['user', 'q1'], ['assistant', 'a1'], ['user', 'q2']]);
});

test('systemPrompt: reply language and follow-up marker', () => {
    assert.match(systemPrompt({ lang: 'hi' }), /Reply in Hindi/);
    assert.match(systemPrompt({}), /same language as the reader/);
    assert.ok(systemPrompt({}).includes(FOLLOWUP_MARKER));
});

test('renderSources: main article gets its body, others a short description', () => {
    const out = renderSources(SOURCES);
    assert.match(out, /Six people died/);
    assert.ok(!out.includes('undefined'));
});

test('parseAnswer: answer and follow-ups; tolerant of junk', () => {
    const raw = `Six died [1]. Brakes failed [2].\n${FOLLOWUP_MARKER}\n["Who drove?", "Any arrests?", "What next?", "Extra?"]`;
    assert.deepEqual(parseAnswer(raw), { answer: 'Six died [1]. Brakes failed [2].', followUps: ['Who drove?', 'Any arrests?', 'What next?'] });
    assert.deepEqual(parseAnswer('Just text'), { answer: 'Just text', followUps: [] });
    assert.deepEqual(parseAnswer(`x\n${FOLLOWUP_MARKER} not json`), { answer: 'x', followUps: [] });
});

test('citedNumbers / toCitations: valid numbers in order of first use', () => {
    assert.deepEqual(citedNumbers('a [2] b [1][2] c [9] d [0]', 2), [2, 1]);
    assert.deepEqual(toCitations('x [2]', SOURCES).map((c) => [c.n, c.sourceName]), [[2, 'TOI']]);
});

test('createMarkerFilter: hides follow-ups even when the marker is split across chunks', () => {
    const f = createMarkerFilter();
    const chunks = ['Hello wor', 'ld [1].\n<<<FOL', 'LOWUPS>>>\n["a"]'];
    const shown = chunks.map((c) => f.push(c)).join('') + f.flush();
    assert.equal(shown, 'Hello world [1].\n');
    const g = createMarkerFilter();
    assert.equal(g.push('a < b <<') + g.push(' c') + g.flush(), 'a < b << c');
});

test('cleanArticle: trims, accepts source.name, rejects bad dates', () => {
    const a = cleanArticle({ title: ' T ', url: 'https://x', source: { name: 'S' }, publishedAt: 'nope' });
    assert.equal(a.title, 'T');
    assert.equal(a.sourceName, 'S');
    assert.equal(a.publishedAt, undefined);
});

function fakeLLM(text) {
    const calls = [];
    return {
        calls,
        async *stream(req) {
            calls.push(req);
            for (const piece of text.match(/.{1,7}/gs)) yield piece;
            return { model: 'm', truncated: false };
        },
    };
}
const noUsage = { getUsage: async () => 0, addUsage: async () => {} };

test('answerTurn: streams visible text, saves both messages with citations and follow-ups', async () => {
    const llm = fakeLLM(`Six died [1], brakes [2].\n${FOLLOWUP_MARKER}\n["Who?","Why?","Next?"]`);
    const deltas = [];
    const pushes = [];
    const thread = { _id: 't1', userId: 'u1', articleUrl: 'https://n/1', lang: 'en', messages: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'reply' }] };
    const out = await answerTurn({
        thread, content: 'What happened?', llm, usage: noUsage,
        sourcesFn: async () => SOURCES,
        Thread: { updateOne: async (q, u) => pushes.push(u.$push.messages.$each) },
        cache: { findById: () => ({ lean: async () => null }), updateOne: async () => {} },
        onDelta: (t) => deltas.push(t),
        cfg: { userDaily: 5, globalDaily: 5 },
    });
    assert.equal(deltas.join(''), 'Six died [1], brakes [2].\n');
    assert.equal(out.assistant.content, 'Six died [1], brakes [2].');
    assert.deepEqual(out.assistant.followUps, ['Who?', 'Why?', 'Next?']);
    assert.deepEqual(out.assistant.citations.map((c) => c.n), [1, 2]);
    assert.deepEqual(pushes[0].map((m) => m.role), ['user', 'assistant']);
    const sent = llm.calls[0].messages;
    assert.deepEqual(sent.slice(-3).map((m) => m.content), ['earlier', 'reply', 'What happened?']);
});

test('answerTurn: quick action on a new thread is served from cache without the LLM', async () => {
    const llm = fakeLLM('should not be called');
    const out = await answerTurn({
        thread: { _id: 't', userId: 'u', articleUrl: 'https://n/1', messages: [] },
        action: 'summarize', llm, usage: noUsage,
        sourcesFn: async () => SOURCES,
        Thread: { updateOne: async () => {} },
        cache: { findById: () => ({ lean: async () => ({ content: 'cached summary [1]', citations: [{ n: 1 }], followUps: ['x'] }) }) },
        cfg: { userDaily: 0, globalDaily: 0 }, // limits don't apply to cache hits
    });
    assert.equal(out.cached, true);
    assert.equal(out.user.content, 'Summarise this article');
    assert.equal(llm.calls.length, 0);
});

test('checkLimits: per-user and global daily caps', async () => {
    const usage = (mine, all) => ({ getUsage: async (name) => (name === 'chat' ? all : mine) });
    await checkLimits('u', { usage: usage(1, 1), cfg: { userDaily: 2, globalDaily: 2 } });
    await assert.rejects(checkLimits('u', { usage: usage(2, 0), cfg: { userDaily: 2, globalDaily: 9 } }), { status: 429, message: /Daily chat limit/ });
    await assert.rejects(checkLimits('u', { usage: usage(0, 9), cfg: { userDaily: 2, globalDaily: 9 } }), { status: 429, message: /busy/ });
});

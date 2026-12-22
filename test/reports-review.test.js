const test = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { reporterWeight, summarizeReports, parseReport, fileReport, DAILY_LIMIT } = require('../src/modules/verify/reports');
const { triage, parseVerdict, reportOutcome, setVerdict } = require('../src/modules/verify/review');
const { scoreStory } = require('../src/modules/verify/score');
const { requireRole } = require('../src/middleware/requireRole');

const NOW = new Date('2026-12-20T12:00:00Z');
const DAY = 864e5;
const id = () => new Types.ObjectId();

// Chainable lean() query result.
const q = (v) => {
    const chain = { select: () => chain, sort: () => chain, limit: () => chain, lean: async () => v };
    return chain;
};

test('reporter weight: new accounts weigh little, track record moves it', () => {
    assert.equal(reporterWeight({ accountAgeDays: 1 }), 0.2);
    assert.equal(reporterWeight({ accountAgeDays: 30 }), 0.5);
    assert.ok(reporterWeight({ accountAgeDays: 30, upheld: 8 }) > 0.8);
    assert.ok(reporterWeight({ accountAgeDays: 30, rejected: 8 }) < 0.15);
    assert.ok(reporterWeight({ accountAgeDays: 30, upheld: 100 }) <= 1);
});

test('report summary: weights add up, rejected reports count for nothing', () => {
    const s = summarizeReports([
        { weight: 0.5, newAccount: false, at: new Date(NOW - 5 * 3600e3) },
        { weight: 0.4, newAccount: false, at: new Date(NOW - 3600e3 * 2) },
        { weight: 0.5, newAccount: false, at: new Date(NOW - 3600e3 * 3), outcome: 'rejected' },
    ], { now: NOW });
    assert.equal(s.count, 3);
    assert.equal(s.weight, 0.9);
    assert.equal(s.brigading, false);
});

test('brigading: a burst from new accounts is flagged and their reports ignored', () => {
    const burst = Array.from({ length: 10 }, (_, i) => ({ weight: 0.2, newAccount: i < 8, at: new Date(NOW - i * 60e3) }));
    const s = summarizeReports(burst, { now: NOW });
    assert.equal(s.brigading, true);
    assert.equal(s.weight, 0.4, 'only the two established accounts count');
    // Same burst from established accounts is not brigading.
    assert.equal(summarizeReports(burst.map((r) => ({ ...r, newAccount: false })), { now: NOW }).brigading, false);
});

test('reports move the score at most maxReportPenalty, never into hiding', () => {
    const members = [{ _id: 'a', sourceId: 'x', sourceName: 'X', trust: 0.8 }];
    const base = scoreStory({}, members, { now: NOW, owners: new Map([['x', 'x']]) }).score;
    const heavy = scoreStory({ reports: { count: 500, weight: 400 } }, members, { now: NOW, owners: new Map([['x', 'x']]) });
    assert.equal(base - heavy.score, 10);
    assert.ok(heavy.reasons.some((r) => r.code === 'reports'));
    assert.ok(heavy.score >= 20);
});

test('report validation', () => {
    const a = String(id());
    assert.ok(parseReport({}).error);
    assert.ok(parseReport({ articleId: a, reason: 'spam' }).error);
    assert.ok(parseReport({ articleId: a, reason: 'fake', evidenceUrl: 'javascript:alert(1)' }).error);
    assert.ok(parseReport({ articleId: a, reason: 'fake', evidenceUrl: 'http://x.com' }).error, 'https only');
    const ok = parseReport({ articleId: a, reason: 'fake', note: ` ${'n'.repeat(400)} `, evidenceUrl: 'https://boomlive.in/x' });
    assert.equal(ok.value.note.length, 300);
    assert.equal(ok.value.evidenceUrl, 'https://boomlive.in/x');
});

function fakeReportModels({ todayCount = 0, existing = [], article } = {}) {
    const created = [];
    const storyUpdates = [];
    return {
        created,
        storyUpdates,
        m: {
            Report: {
                countDocuments: async () => todayCount,
                aggregate: async () => [{ _id: 'upheld', n: 3 }],
                create: async (doc) => {
                    if (existing.some((r) => String(r.userId) === String(doc.userId) && String(r.articleId) === String(doc.articleId))) {
                        const e = new Error('dup'); e.code = 11000; throw e;
                    }
                    created.push(doc); existing.push(doc); return doc;
                },
                find: () => q(existing),
            },
            Article: { findById: () => q(article) },
            Story: { updateOne: async (f, u) => { storyUpdates.push(u); } },
        },
    };
}

test('fileReport: stores a weighted report and refreshes the story summary', async () => {
    const storyId = id();
    const article = { _id: id(), storyId };
    const user = { _id: id(), createdAt: new Date(NOW - 2 * DAY) };
    const f = fakeReportModels({ article });
    const r = await fileReport({ user, body: { articleId: String(article._id), reason: 'fake' }, now: NOW, m: f.m });
    assert.equal(r.status, 201);
    assert.equal(f.created[0].newAccount, true);
    assert.equal(f.created[0].weight, reporterWeight({ accountAgeDays: 2, upheld: 3 }));
    assert.equal(f.storyUpdates[0].$set.reports.count, 1);
    // Second report on the same article: conflict.
    const again = await fileReport({ user, body: { articleId: String(article._id), reason: 'fake' }, now: NOW, m: f.m });
    assert.equal(again.status, 409);
});

test('fileReport: daily limit and unknown article', async () => {
    const user = { _id: id(), createdAt: new Date(NOW - 90 * DAY) };
    const limited = fakeReportModels({ todayCount: DAILY_LIMIT, article: { _id: id() } });
    assert.equal((await fileReport({ user, body: { articleId: String(id()), reason: 'old' }, now: NOW, m: limited.m })).status, 429);
    const missing = fakeReportModels({ article: null });
    assert.equal((await fileReport({ user, body: { articleId: String(id()), reason: 'old' }, now: NOW, m: missing.m })).status, 404);
});

test('triage: reported and disputed stories first; quiet credible ones skipped', () => {
    assert.equal(triage({ sourceCount: 5, verification: { score: 88, reasons: [{ code: 'independent' }] } }), null);
    const reported = triage({ sourceCount: 1, reports: { count: 3, weight: 1.2 }, verification: { score: 60, reasons: [] } });
    const disputed = triage({ sourceCount: 2, verification: { score: 45, reasons: [{ code: 'disputed' }] } });
    const wideLow = triage({ sourceCount: 4, verification: { score: 62, reasons: [] } });
    assert.deepEqual(reported.why, ['reported']);
    assert.deepEqual(disputed.why, ['disputed']);
    assert.deepEqual(wideLow.why, ['wide_low']);
    assert.ok(reported.priority > disputed.priority && disputed.priority > wideLow.priority);
});

test('verdict validation and report outcomes', () => {
    assert.ok(parseVerdict({ verdict: 'fake' }).error);
    assert.ok(parseVerdict({ verdict: 'false' }).error, 'a note is required to mark false');
    assert.deepEqual(parseVerdict({ verdict: 'true' }).value, { verdict: 'true', note: undefined, url: undefined });
    assert.ok(parseVerdict({ verdict: 'false', note: 'x', url: 'ftp://a' }).error);
    assert.deepEqual(parseVerdict({ clear: true }).value, { clear: true });
    assert.equal(reportOutcome('false'), 'upheld');
    assert.equal(reportOutcome('misleading'), 'upheld');
    assert.equal(reportOutcome('true'), 'rejected');
    assert.equal(reportOutcome('unproven'), null);
});

test('setVerdict: records the review, settles reports, rescores now', async () => {
    const storyId = id();
    const calls = { story: [], report: [], rescore: 0 };
    const m = {
        Story: { findById: () => q({ _id: storyId }), updateOne: async (f, u) => calls.story.push(u) },
        Report: {
            updateMany: async (f, u) => calls.report.push({ f, u }),
            find: () => q([{ weight: 0.5, newAccount: false, at: NOW, outcome: 'upheld' }]),
        },
        Article: {},
    };
    const rescore = async () => { calls.rescore++; return { score: 2, label: 'false', level: 'human' }; };
    const user = { _id: id() };
    const r = await setVerdict(String(storyId), { user, body: { verdict: 'false', note: 'Old video', url: 'https://www.boomlive.in/a' }, now: NOW, m, rescore });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.verification.score, 2);
    assert.equal(calls.story[0].$set.review.verdict, 'false');
    assert.equal(String(calls.story[0].$set.review.by), String(user._id));
    assert.deepEqual(calls.report[0].u, { $set: { outcome: 'upheld' } });
    assert.equal(calls.rescore, 1);
    assert.equal((await setVerdict('nope', { user, body: { verdict: 'true' }, m, rescore })).status, 404);
});

test('a reviewer verdict overrides the automated score', () => {
    const members = [
        { _id: 'a', sourceId: 'x', sourceName: 'X', trust: 0.9 },
        { _id: 'b', sourceId: 'y', sourceName: 'Y', trust: 0.9 },
    ];
    const owners = new Map([['x', 'x'], ['y', 'y']]);
    const v = scoreStory({ review: { verdict: 'false', at: NOW } }, members, { now: NOW, owners });
    assert.equal(v.score, 2);
    assert.equal(v.label, 'false');
    assert.equal(v.level, 'human');
    assert.equal(v.reasons[0].code, 'review_false');
});

test('requireRole lets only reviewers through', () => {
    const mw = requireRole('reviewer');
    let passed = false;
    let status;
    const res = { status: (s) => { status = s; return { json: () => {} }; } };
    mw({ user: { role: 'user' } }, res, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(status, 403);
    mw({ user: { role: 'reviewer' } }, res, () => { passed = true; });
    assert.equal(passed, true);
});

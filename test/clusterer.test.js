const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { chooseStory, summarizeStory, clusterPending, scoreToCosine } = require('../src/modules/stories/clusterer');

const T = { sameLangThreshold: 0.86, crossLangThreshold: 0.85 };

test('scoreToCosine inverts Atlas cosine score', () => {
    assert.equal(scoreToCosine(1), 1);
    assert.equal(scoreToCosine(0.93), 0.8600000000000001);
});

test('chooseStory: best neighbour with a story above its language threshold', () => {
    const doc = { _id: 'me', lang: 'en' };
    assert.equal(chooseStory(doc, [], T), null);
    assert.equal(chooseStory(doc, [{ _id: 'a', storyId: 's1', lang: 'en', cos: 0.85 }], T), null, 'same-lang needs 0.86');
    assert.equal(chooseStory(doc, [{ _id: 'a', storyId: 's1', lang: 'hi', cos: 0.855 }], T), 's1', 'cross-lang needs 0.85');
    assert.equal(chooseStory(doc, [
        { _id: 'me', storyId: 'self', lang: 'en', cos: 1 },
        { _id: 'b', lang: 'en', cos: 0.99 }, // no story yet
        { _id: 'c', storyId: 's2', lang: 'en', cos: 0.9 },
        { _id: 'd', storyId: 's3', lang: 'en', cos: 0.95 },
    ], T), 's3');
});

test('summarizeStory: lead, counts, velocity, TTL', () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const arts = [
        { _id: 1, title: 'No image', sourceName: 'A', sourceId: 'a-1', lang: 'en', trust: 0.99, publishedAt: '2026-12-22T01:00:00Z', category: 'crime' },
        { _id: 2, title: 'Lead', sourceName: 'B', sourceId: 'b-1', lang: 'en', trust: 0.9, urlToImage: 'x', publishedAt: '2026-12-22T08:00:00Z', category: 'crime', state: 'IN-DL' },
        { _id: 3, title: 'Hindi', sourceName: 'C', sourceId: 'c-1', lang: 'hi', trust: 0.8, urlToImage: 'y', publishedAt: '2026-12-22T10:00:00Z' },
        { _id: 4, title: 'Same pub', sourceName: 'B', sourceId: 'b-2', lang: 'en', trust: 0.9, urlToImage: 'z', publishedAt: '2026-12-22T11:00:00Z' },
    ];
    const s = summarizeStory(arts, now);
    assert.equal(s.title, 'Lead');
    assert.equal(s.leadArticleId, 2);
    assert.equal(s.category, 'crime');
    assert.equal(s.state, 'IN-DL');
    assert.equal(s.articleCount, 4);
    assert.equal(s.sourceCount, 3, 'publishers, not feeds');
    assert.deepEqual(s.langs, ['en', 'hi']);
    assert.equal(s.firstSeen.toISOString(), '2026-12-22T01:00:00.000Z');
    assert.equal(s.lastSeen.toISOString(), '2026-12-22T11:00:00.000Z');
    assert.equal(s.velocity, 0.33, 'B and C published in the last 6h → 2/6');
    assert.ok(s.expiresAt > now);
});

function fakeModels(pendingDocs, existing = []) {
    const writes = { article: [], story: [] };
    const all = [...existing, ...pendingDocs];
    const Article = {
        countDocuments: async () => pendingDocs.length,
        find(q) {
            const chain = {
                sort: () => chain, limit: () => chain, select: () => chain,
                lean: async () => {
                    if (q.storyId?.$in) {
                        const ids = q.storyId.$in.map(String);
                        return all.filter((a) => a.storyId && ids.includes(String(a.storyId)));
                    }
                    return pendingDocs;
                },
            };
            return chain;
        },
        async bulkWrite(ops) {
            writes.article.push(...ops);
            for (const op of ops) {
                const a = all.find((x) => x._id === op.updateOne.filter._id);
                Object.assign(a, op.updateOne.update.$set);
            }
        },
    };
    const Story = { async bulkWrite(ops) { writes.story.push(...ops); } };
    return { Article, Story, writes };
}

test('clusterPending: joins remote stories, clusters within the run, creates new ones', async () => {
    const existingStory = new mongoose.Types.ObjectId();
    const existing = [{ _id: 'old', storyId: existingStory, title: 'Old', sourceName: 'X', lang: 'en', publishedAt: '2026-12-21T10:00:00Z' }];
    const docs = [
        { _id: 'a', lang: 'en', publishedAt: '2026-12-22T01:00:00Z', embedding: [1, 0, 0], title: 'A', sourceName: 'P' },
        { _id: 'b', lang: 'hi', publishedAt: '2026-12-22T02:00:00Z', embedding: [0.9, Math.sqrt(1 - 0.81), 0], title: 'B', sourceName: 'Q' },
        { _id: 'c', lang: 'en', publishedAt: '2026-12-22T03:00:00Z', embedding: [0, 0, 1], title: 'C', sourceName: 'R' },
    ];
    const { Article, Story, writes } = fakeModels(docs, existing);
    // Remote index only knows 'old', which is close to 'c'.
    const search = async (vec) => (vec[2] === 1 ? [{ _id: 'old', storyId: existingStory, lang: 'en', cos: 0.9 }] : []);

    const res = await clusterPending({ Article, Story, search, now: new Date('2026-12-22T04:00:00Z') });

    assert.equal(res.clustered, 3);
    assert.equal(res.created, 1, 'a starts a story');
    assert.equal(res.joined, 2, 'b joins a (in-run, cross-lang 0.9), c joins old');
    const sid = Object.fromEntries(writes.article.map((o) => [o.updateOne.filter._id, String(o.updateOne.update.$set.storyId)]));
    assert.equal(sid.a, sid.b);
    assert.equal(sid.c, String(existingStory));
    assert.equal(res.stories, 2);
    const oldStory = writes.story.find((o) => String(o.updateOne.filter._id) === String(existingStory));
    assert.equal(oldStory.updateOne.update.$set.articleCount, 2);
});

test('clusterPending: nothing pending → no work', async () => {
    const { Article, Story } = fakeModels([]);
    assert.deepEqual(await clusterPending({ Article, Story, search: async () => [] }), { pending: 0, clustered: 0, joined: 0, created: 0, stories: 0 });
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { preferenceOptions, validatePreferences, seedAffinities, updatePreferences } = require('../src/modules/personalization/preferences.service');

const OPTS = preferenceOptions();

test('preferenceOptions: languages, states, topics and publishers from config', () => {
    const codes = OPTS.langs.map((l) => l.code);
    for (const l of ['en', 'hi', 'ta', 'ml']) assert.ok(codes.includes(l));
    assert.equal(OPTS.langs.find((l) => l.code === 'hi').nativeName, 'हिन्दी');
    assert.equal(OPTS.states.length, 36);
    assert.ok(OPTS.topics.includes('sports') && !OPTS.topics.includes('other'));
    assert.ok(OPTS.sources.includes('The Hindu'));
    assert.ok(!OPTS.sources.includes('The Indian Express'), 'disabled sources are not offered');
});

test('validatePreferences: normalises good input', () => {
    assert.deepEqual(
        validatePreferences({ langs: ['EN', 'hi', 'en'], state: 'in-mh', topics: ['Sports', 'business'], hiddenSources: [' NDTV '], mutedCategories: ['crime'] }, OPTS),
        { langs: ['en', 'hi'], state: 'IN-MH', topics: ['sports', 'business'], hiddenSources: ['NDTV'], mutedCategories: ['crime'] },
    );
    assert.deepEqual(validatePreferences({ state: null }, OPTS), { state: null });
});

test('validatePreferences: rejects bad input', () => {
    for (const body of [{}, { langs: [] }, { langs: ['xx'] }, { state: 'IN-ZZ' }, { topics: ['gossip'] }, { topics: 'sports' }, { hiddenSources: 'x' }]) {
        assert.throws(() => validatePreferences(body, OPTS), { status: 400 }, JSON.stringify(body));
    }
});

test('seedAffinities: raises chosen topics to 2 without lowering learned values', () => {
    assert.deepEqual(seedAffinities([{ k: 'sports', v: 5 }, { k: 'crime', v: -1 }], ['sports', 'health']), [
        { k: 'sports', v: 5 }, { k: 'crime', v: -1 }, { k: 'health', v: 2 },
    ]);
});

test('updatePreferences: seeds posVec from topic centroid only for users without signals', async () => {
    const sets = [];
    let stored = {};
    const Profile = {
        findById: () => {
            const q = { select: () => q, lean: async () => stored };
            return q;
        },
        updateOne: async (f, u) => { sets.push(u.$set); stored = { prefs: { onboardedAt: u.$set['prefs.onboardedAt'], topics: u.$set['prefs.topics'] } }; },
    };
    let articleQuery;
    const Article = {
        find(q) {
            articleQuery = q;
            const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: async () => [{ embedding: [1, 0] }, { embedding: [0, 1] }] };
            return chain;
        },
    };
    const out = await updatePreferences({ userId: 'u', update: { topics: ['sports'], langs: ['hi'] }, Profile, Article });
    assert.ok(Math.abs(sets[0].posVec[0] - Math.SQRT1_2) < 1e-9);
    assert.deepEqual(articleQuery.lang, { $in: ['hi'] });
    assert.deepEqual(sets[0].categoryAff, [{ k: 'sports', v: 2 }]);
    assert.equal(out.onboarded, true);

    stored = { posCount: 4 };
    await updatePreferences({ userId: 'u', update: { topics: ['health'] }, Profile, Article });
    assert.equal(sets[1].posVec, undefined, 'learned users keep their vector');
});

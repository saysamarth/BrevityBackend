const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSettings, withDefaults, inQuietHours, localHour, localDay, localDayStart, DEFAULT_SETTINGS } = require('../src/modules/notify/settings');

test('validateSettings keeps known fields and rejects bad ones', () => {
    assert.deepEqual(validateSettings({ breaking: false, digestHour: 7, quietStart: 23, quietEnd: 6, maxPerDay: 2, utcOffsetMin: 330, junk: 1 }), {
        breaking: false, digestHour: 7, quietStart: 23, quietEnd: 6, maxPerDay: 2, utcOffsetMin: 330,
    });
    for (const body of [{}, { breaking: 'no' }, { digestHour: 24 }, { quietStart: 1.5 }, { maxPerDay: 11 }, { utcOffsetMin: 900 }]) {
        assert.throws(() => validateSettings(body), { status: 400 }, JSON.stringify(body));
    }
});

test('withDefaults fills missing fields', () => {
    assert.deepEqual(withDefaults(null), { ...DEFAULT_SETTINGS });
    assert.equal(withDefaults({ digest: false, quietStart: null }).digest, false);
    assert.equal(withDefaults({ quietStart: null }).quietStart, DEFAULT_SETTINGS.quietStart);
});

test('local time uses the UTC offset (IST)', () => {
    const s = withDefaults(null); // +330
    const now = new Date('2026-12-22T20:00:00Z'); // 01:30 IST on the 23rd
    assert.equal(localHour(s, now), 1);
    assert.equal(localDay(s, now), '2026-12-23');
    assert.equal(localDayStart(s, now).toISOString(), '2026-12-22T18:30:00.000Z');
});

test('quiet hours wrap midnight; equal start/end means never quiet', () => {
    const s = withDefaults(null); // 22 → 7 IST
    assert.equal(inQuietHours(s, new Date('2026-12-22T17:00:00Z')), true); // 22:30 IST
    assert.equal(inQuietHours(s, new Date('2026-12-22T01:00:00Z')), true); // 06:30 IST
    assert.equal(inQuietHours(s, new Date('2026-12-22T02:00:00Z')), false); // 07:30 IST
    assert.equal(inQuietHours({ ...s, quietStart: 13, quietEnd: 15 }, new Date('2026-12-22T08:00:00Z')), true); // 13:30 IST
    assert.equal(inQuietHours({ ...s, quietStart: 9, quietEnd: 9 }, new Date('2026-12-22T04:00:00Z')), false);
});

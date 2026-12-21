/**
 * Notification settings: defaults, validation and local-time helpers.
 * Pure functions (no DB) so they are easy to test.
 */

const DEFAULT_SETTINGS = Object.freeze({
    breaking: true,
    digest: true,
    storyUpdates: true,
    digestHour: 8,
    quietStart: 22,
    quietEnd: 7,
    maxPerDay: 4,
    utcOffsetMin: 330, // India
});

const BOOLS = ['breaking', 'digest', 'storyUpdates'];
const HOURS = ['digestHour', 'quietStart', 'quietEnd'];

function bad(message) {
    return Object.assign(new Error(message), { status: 400 });
}

/** Validate a partial settings update; returns the $set-able subset. Throws {status:400}. */
function validateSettings(body = {}) {
    const out = {};
    for (const k of BOOLS) {
        if (body[k] === undefined) continue;
        if (typeof body[k] !== 'boolean') throw bad(`${k} must be true or false`);
        out[k] = body[k];
    }
    for (const k of HOURS) {
        if (body[k] === undefined) continue;
        if (!Number.isInteger(body[k]) || body[k] < 0 || body[k] > 23) throw bad(`${k} must be an hour 0-23`);
        out[k] = body[k];
    }
    if (body.maxPerDay !== undefined) {
        if (!Number.isInteger(body.maxPerDay) || body.maxPerDay < 0 || body.maxPerDay > 10) throw bad('maxPerDay must be 0-10');
        out.maxPerDay = body.maxPerDay;
    }
    if (body.utcOffsetMin !== undefined) {
        if (!Number.isInteger(body.utcOffsetMin) || Math.abs(body.utcOffsetMin) > 14 * 60) throw bad('utcOffsetMin must be minutes within ±840');
        out.utcOffsetMin = body.utcOffsetMin;
    }
    if (!Object.keys(out).length) throw bad('Nothing to update');
    return out;
}

/** Settings doc (or null) merged over the defaults. */
function withDefaults(doc) {
    const s = { ...DEFAULT_SETTINGS };
    if (doc) for (const k of Object.keys(DEFAULT_SETTINGS)) if (doc[k] !== undefined && doc[k] !== null) s[k] = doc[k];
    return s;
}

/** The user's local wall-clock time as a Date whose UTC fields are local. */
function localTime(settings, now = new Date()) {
    return new Date(now.getTime() + (settings.utcOffsetMin ?? DEFAULT_SETTINGS.utcOffsetMin) * 60e3);
}

const localHour = (settings, now) => localTime(settings, now).getUTCHours();

/** "YYYY-MM-DD" of the user's local day. */
const localDay = (settings, now) => localTime(settings, now).toISOString().slice(0, 10);

/** Start of the user's local day, as a real (UTC) instant. */
function localDayStart(settings, now = new Date()) {
    const lt = localTime(settings, now);
    const startLocal = Date.UTC(lt.getUTCFullYear(), lt.getUTCMonth(), lt.getUTCDate());
    return new Date(startLocal - (settings.utcOffsetMin ?? DEFAULT_SETTINGS.utcOffsetMin) * 60e3);
}

/** True inside [quietStart, quietEnd) local time; the range may wrap midnight. Equal = never quiet. */
function inQuietHours(settings, now = new Date()) {
    const { quietStart: s, quietEnd: e } = settings;
    if (s === e) return false;
    const h = localHour(settings, now);
    return s < e ? h >= s && h < e : h >= s || h < e;
}

module.exports = { DEFAULT_SETTINGS, validateSettings, withDefaults, localTime, localHour, localDay, localDayStart, inQuietHours };

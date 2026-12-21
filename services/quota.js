/**
 * Daily quota budgeting for free-tier APIs.
 *
 * Gemini's per-day quotas reset at midnight Pacific time, so days are keyed
 * in America/Los_Angeles. The allowance is a token bucket: by any moment of the
 * day you may have used `dailyBudget * fractionOfDayElapsed` (plus one run's
 * worth), so early runs can't starve the rest of the day.
 */
const QUOTA_TZ = 'America/Los_Angeles';
const DAY_MIN = 24 * 60;

/** { day: 'YYYY-MM-DD', minuteOfDay } in the quota timezone. */
function quotaClock(now = new Date(), timeZone = QUOTA_TZ) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-CA', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        }).formatToParts(now).map((p) => [p.type, p.value]),
    );
    return { day: `${parts.year}-${parts.month}-${parts.day}`, minuteOfDay: Number(parts.hour) * 60 + Number(parts.minute) };
}

/**
 * How many units this run may spend.
 * @param {object} o
 * @param {number} o.dailyBudget   units allowed per quota day
 * @param {number} o.used          units already spent today
 * @param {number} o.minuteOfDay   0..1439 in the quota timezone
 * @param {number} o.intervalMin   minutes between scheduled runs
 * @param {number} [o.perRunCap]   hard ceiling for a single run
 */
function runAllowance({ dailyBudget, used, minuteOfDay, intervalMin, perRunCap = Infinity }) {
    const accrued = Math.floor((dailyBudget * Math.min(DAY_MIN, minuteOfDay + intervalMin)) / DAY_MIN);
    return Math.max(0, Math.min(perRunCap, Math.min(accrued, dailyBudget) - used));
}

/** Read today's usage for a quota name. */
async function getUsage(name, { model, now } = {}) {
    const QuotaUsage = model || require('../models/quotaUsage');
    const { day } = quotaClock(now);
    const doc = await QuotaUsage.findById(`${name}:${day}`).lean();
    return doc?.count || 0;
}

/** Add to today's usage for a quota name. */
async function addUsage(name, n, { model, now = new Date() } = {}) {
    if (!n) return;
    const QuotaUsage = model || require('../models/quotaUsage');
    const { day } = quotaClock(now);
    await QuotaUsage.updateOne(
        { _id: `${name}:${day}` },
        { $inc: { count: n }, $setOnInsert: { expiresAt: new Date(now.getTime() + 30 * 864e5) } },
        { upsert: true },
    );
}

module.exports = { quotaClock, runAllowance, getUsage, addUsage, QUOTA_TZ };

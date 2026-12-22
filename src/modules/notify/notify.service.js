const { withDefaults, inQuietHours, localDayStart } = require('./settings');

const DAY = 24 * 3600e3;
const LOG_TTL_DAYS = 30;

/** Which settings toggle governs each notification type (none = always allowed). */
const TOGGLE = { breaking: 'breaking', digest: 'digest', story_update: 'storyUpdates' };

function models() {
    return {
        Settings: require('./settings.model'),
        Device: require('./device.model'),
        Notification: require('./notification.model'),
    };
}

/**
 * Send one notification to every device of one user, if their settings allow it.
 * Checks, in order: type toggle, quiet hours, de-dup key, daily cap, devices.
 *
 * @returns {Promise<{status: 'sent'|'disabled'|'quiet'|'duplicate'|'cap'|'no_device'|'failed', id?, delivered?}>}
 */
async function sendToUser({
    userId,
    type,
    key,
    title,
    body,
    image,
    data = {},
    articleId,
    storyId,
    now = new Date(),
    ignoreQuietHours = false,
    pusher,
    m = models(),
    settings: preloaded,
}) {
    const settings = preloaded || withDefaults(await m.Settings.findById(userId).lean());
    const toggle = TOGGLE[type];
    if (toggle && settings[toggle] === false) return { status: 'disabled' };
    if (!ignoreQuietHours && inQuietHours(settings, now)) return { status: 'quiet' };
    if (key && (await m.Notification.exists({ userId, type, key }))) return { status: 'duplicate' };
    // Corrections are never capped: a reader who saw a false story should hear it was false.
    if (type !== 'test' && type !== 'correction') {
        const today = await m.Notification.countDocuments({
            userId,
            type: { $ne: 'test' },
            sentAt: { $gte: localDayStart(settings, now) },
        });
        if (today >= settings.maxPerDay) return { status: 'cap' };
    }
    const devices = await m.Device.find({ userId }).lean();
    if (!devices.length) return { status: 'no_device' };

    const log = await m.Notification.create({
        userId, type, key, articleId, storyId, title, sentAt: now,
        expiresAt: new Date(now.getTime() + LOG_TTL_DAYS * DAY),
    });
    const id = String(log._id);
    let delivered = 0;
    const dead = [];
    const errors = [];
    for (const d of devices) {
        const r = await pusher.send(d.token, {
            title,
            body,
            image,
            collapseKey: key ? `${type}:${key}` : undefined,
            data: { ...data, type, notificationId: id },
        });
        if (r.ok) delivered++;
        else if (r.invalidToken) dead.push(d.token);
        else errors.push(r.error);
    }
    if (dead.length) await m.Device.deleteMany({ token: { $in: dead } });
    if (!delivered) {
        // Not delivered anywhere: don't let it count against the cap or block a retry.
        await m.Notification.deleteOne({ _id: log._id });
        return { status: 'failed', removedDevices: dead.length, error: errors[0] };
    }
    await m.Notification.updateOne({ _id: log._id }, { $set: { devices: delivered } });
    return { status: 'sent', id, delivered, removedDevices: dead.length };
}

/** Tally of sendToUser results, e.g. { sent: 3, quiet: 1 }. */
function tally(results) {
    const out = {};
    for (const r of results) out[r.status] = (out[r.status] || 0) + 1;
    return out;
}

module.exports = { sendToUser, tally, TOGGLE };

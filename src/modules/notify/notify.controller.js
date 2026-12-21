const Device = require('./device.model');
const Settings = require('./settings.model');
const Notification = require('./notification.model');
const { validateSettings, withDefaults } = require('./settings');
const mongoose = require('mongoose');
const { sendToUser } = require('./notify.service');
const { getPusher } = require('../../providers/push');

const TEST_PER_DAY = 3;

const MAX_TOKEN = 4096;
const PLATFORMS = ['android', 'ios', 'web'];

/**
 * POST /api/devices { token, platform?, lang?, appVersion?, utcOffsetMin? }
 * Registers (or re-assigns) a push token to the signed-in user. Also keeps the
 * user's UTC offset current so quiet hours and the digest follow the phone.
 */
async function registerDevice(req, res, next) {
    const { token, platform = 'android', lang, appVersion, utcOffsetMin } = req.body || {};
    if (typeof token !== 'string' || !token.trim() || token.length > MAX_TOKEN) {
        return res.status(400).json({ success: false, message: 'token is required' });
    }
    if (!PLATFORMS.includes(platform)) {
        return res.status(400).json({ success: false, message: `platform must be one of ${PLATFORMS.join(', ')}` });
    }
    const now = new Date();
    try {
        await Device.updateOne(
            { token: token.trim() },
            {
                $set: {
                    userId: req.user._id,
                    platform,
                    lang: typeof lang === 'string' ? lang.slice(0, 8).toLowerCase() : undefined,
                    appVersion: typeof appVersion === 'string' ? appVersion.slice(0, 32) : undefined,
                    lastSeenAt: now,
                },
                $setOnInsert: { createdAt: now },
            },
            { upsert: true },
        );
        if (Number.isInteger(utcOffsetMin) && Math.abs(utcOffsetMin) <= 840) {
            await Settings.updateOne({ _id: req.user._id }, { $set: { utcOffsetMin } }, { upsert: true });
        }
        return res.json({ success: true });
    } catch (error) {
        return next(error);
    }
}

/** DELETE /api/devices { token } (on logout). */
async function unregisterDevice(req, res, next) {
    const token = req.body?.token;
    if (typeof token !== 'string' || !token.trim()) {
        return res.status(400).json({ success: false, message: 'token is required' });
    }
    try {
        const { deletedCount } = await Device.deleteOne({ token: token.trim(), userId: req.user._id });
        return res.json({ success: true, data: { removed: deletedCount } });
    } catch (error) {
        return next(error);
    }
}

/** GET /api/notifications/settings */
async function getSettings(req, res, next) {
    try {
        const doc = await Settings.findById(req.user._id).lean();
        return res.json({ success: true, data: withDefaults(doc) });
    } catch (error) {
        return next(error);
    }
}

/** PUT /api/notifications/settings { breaking?, digest?, storyUpdates?, digestHour?, quietStart?, quietEnd?, maxPerDay?, utcOffsetMin? } */
async function putSettings(req, res, next) {
    let update;
    try {
        update = validateSettings(req.body);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }
    try {
        await Settings.updateOne({ _id: req.user._id }, { $set: { ...update, updatedAt: new Date() } }, { upsert: true });
        const doc = await Settings.findById(req.user._id).lean();
        return res.json({ success: true, data: withDefaults(doc) });
    } catch (error) {
        return next(error);
    }
}

/** POST /api/notifications/:id/opened (the app reports taps, for open-rate). */
async function markOpened(req, res, next) {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid id' });
    try {
        await Notification.updateOne({ _id: req.params.id, userId: req.user._id, openedAt: null }, { $set: { openedAt: new Date() } });
        return res.json({ success: true });
    } catch (error) {
        return next(error);
    }
}

/** POST /api/notifications/test: push a sample notification to the caller's devices. */
async function sendTest(req, res, next) {
    const pusher = getPusher();
    if (!pusher.enabled) return res.status(503).json({ success: false, message: 'Push notifications are not configured on the server' });
    try {
        const recent = await Notification.countDocuments({ userId: req.user._id, type: 'test', sentAt: { $gte: new Date(Date.now() - 24 * 3600e3) } });
        if (recent >= TEST_PER_DAY) return res.status(429).json({ success: false, message: 'Test limit reached for today' });
        const out = await sendToUser({
            userId: req.user._id,
            type: 'test',
            title: 'BlyFt notifications are on',
            body: 'This is what breaking news and your daily briefing will look like.',
            data: { route: 'home' },
            ignoreQuietHours: true,
            pusher,
        });
        if (out.status === 'no_device') return res.status(404).json({ success: false, message: 'No registered device' });
        if (out.status !== 'sent') return res.status(502).json({ success: false, message: 'Could not deliver', data: out });
        return res.json({ success: true, data: out });
    } catch (error) {
        return next(error);
    }
}

module.exports = { registerDevice, unregisterDevice, getSettings, putSettings, markOpened, sendTest };

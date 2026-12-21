const { validateEvents, recordEvents } = require('./profile.service');

/**
 * POST /api/events  { events: [{ articleId | url, type, dwellMs?, at? }] }
 * Types: view (with dwellMs), share, read_full, chat, hide_source, not_interested,
 * and like / dislike / bookmark (the reaction and bookmark endpoints already
 * record those server-side, so apps should not send them twice).
 */
async function postEvents(req, res, next) {
    const { valid, errors } = validateEvents(req.body?.events);
    if (!valid.length) {
        return res.status(400).json({ success: false, message: errors[0] || 'No events', errors });
    }
    try {
        const result = await recordEvents({ userId: req.user._id, events: valid });
        return res.json({ success: true, data: { ...result, rejected: errors.length }, errors: errors.length ? errors : undefined });
    } catch (error) {
        return next(error);
    }
}

module.exports = { postEvents };

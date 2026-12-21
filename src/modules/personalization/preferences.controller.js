const { preferenceOptions, validatePreferences, updatePreferences, getPreferences } = require('./preferences.service');

/** GET /api/preferences/options (public): languages, states, topics, publishers. */
function getOptions(req, res) {
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({ success: true, data: preferenceOptions() });
}

/** GET /api/preferences */
async function getMine(req, res, next) {
    try {
        res.json({ success: true, data: await getPreferences({ userId: req.user._id }) });
    } catch (error) {
        next(error);
    }
}

/** PUT /api/preferences { langs?, state?, topics?, hiddenSources?, mutedCategories? } */
async function putMine(req, res, next) {
    let update;
    try {
        update = validatePreferences(req.body);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }
    try {
        return res.json({ success: true, data: await updatePreferences({ userId: req.user._id, update }) });
    } catch (error) {
        return next(error);
    }
}

module.exports = { getOptions, getMine, putMine };

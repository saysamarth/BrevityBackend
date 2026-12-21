const express = require('express');
const { authMiddleware } = require('../../middleware/auth');
const { postEvents } = require('./events.controller');
const { getOptions, getMine, putMine } = require('./preferences.controller');

const router = express.Router();

// Batched interaction events from the app (see weights.js for what they mean).
router.post('/events', authMiddleware, postEvents);

// Onboarding / settings: languages, state, topics, hidden publishers, muted topics.
router.get('/preferences/options', getOptions);
router.get('/preferences', authMiddleware, getMine);
router.put('/preferences', authMiddleware, putMine);

module.exports = router;

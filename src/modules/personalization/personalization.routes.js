const express = require('express');
const { authMiddleware } = require('../../middleware/auth');
const { postEvents } = require('./events.controller');

const router = express.Router();

// Batched interaction events from the app (see weights.js for what they mean).
router.post('/events', authMiddleware, postEvents);

module.exports = router;

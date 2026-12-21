const express = require('express');
const { getLatestFeed } = require('./feed.controller');

const router = express.Router();

// Public: same content for everyone, edge-cacheable.
router.get('/latest', getLatestFeed);

module.exports = router;

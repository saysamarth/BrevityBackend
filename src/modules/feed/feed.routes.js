const express = require('express');
const { getLatestFeed } = require('./feed.controller');
const { searchFeed } = require('../search/search.controller');
const { getForYouFeed } = require('./forYou.controller');
const { authMiddleware } = require('../../middleware/auth');

const router = express.Router();

// Public: same content for everyone, edge-cacheable.
router.get('/latest', getLatestFeed);
// Public: hybrid semantic + keyword search over our own articles.
router.get('/search', searchFeed);
// Personal: ranked from the user's profile (see ranker.js).
router.get('/for-you', authMiddleware, getForYouFeed);

module.exports = router;

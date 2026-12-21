const express = require('express');
const { getLatestFeed } = require('./feed.controller');
const { searchFeed } = require('../search/search.controller');
const { getForYouFeed } = require('./forYou.controller');
const { getTrending } = require('../stories/story.controller');
const { authMiddleware } = require('../../middleware/auth');

const router = express.Router();

// Public: same content for everyone, edge-cacheable.
router.get('/latest', getLatestFeed);
// Public: hybrid semantic + keyword search over our own articles.
router.get('/search', searchFeed);
// Public: most widely covered stories of the last 24h, one card each.
router.get('/trending', getTrending);
// Personal: ranked from the user's profile (see ranker.js).
router.get('/for-you', authMiddleware, getForYouFeed);

module.exports = router;

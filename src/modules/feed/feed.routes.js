const express = require('express');
const { getLatestFeed } = require('./feed.controller');
const { searchFeed } = require('../search/search.controller');

const router = express.Router();

// Public: same content for everyone, edge-cacheable.
router.get('/latest', getLatestFeed);
// Public: hybrid semantic + keyword search over our own articles.
router.get('/search', searchFeed);

module.exports = router;

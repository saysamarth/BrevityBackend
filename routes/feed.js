const express = require('express');
const { getLatestFeed } = require('../controllers/feed');

const router = express.Router();

// Public: same content for everyone, edge-cacheable.
router.get('/latest', getLatestFeed);

module.exports = router;

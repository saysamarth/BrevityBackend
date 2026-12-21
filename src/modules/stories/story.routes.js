const express = require('express');
const { getStory } = require('./story.controller');

const router = express.Router();

// Public: full coverage of one story across outlets and languages.
router.get('/:id', getStory);

module.exports = router;

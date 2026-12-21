const express = require('express');
const { authMiddleware } = require('../../middleware/auth');
const { createThread, getThread, postMessage } = require('./chat.controller');

const router = express.Router();

router.use(authMiddleware);
router.post('/threads', createThread);
router.get('/threads/:id', getThread);
router.post('/threads/:id/messages', postMessage);

module.exports = router;

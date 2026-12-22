const express = require('express');
const { authMiddleware: auth } = require('../../middleware/auth');
const { requireRole } = require('../../middleware/requireRole');
const c = require('./verify.controller');

const router = express.Router();
const reviewer = [auth, requireRole('reviewer')];

router.get('/articles/:id', c.getArticleVerification);
router.post('/reports', auth, c.postReport);
router.get('/review/access', auth, c.getAccess);
router.get('/review/queue', ...reviewer, c.getQueue);
router.get('/review/stories/:id', ...reviewer, c.getReviewStory);
router.post('/review/stories/:id', ...reviewer, c.postVerdict);

module.exports = router;

const express = require('express');
const { authMiddleware: auth } = require('../../middleware/auth');
const c = require('./notify.controller');

// Mounted at /api, so auth is per route (a router-wide guard would 401 every unknown /api path).
const router = express.Router();

router.post('/devices', auth, c.registerDevice);
router.delete('/devices', auth, c.unregisterDevice);
router.get('/notifications/settings', auth, c.getSettings);
router.put('/notifications/settings', auth, c.putSettings);
router.post('/notifications/test', auth, c.sendTest);
router.post('/notifications/:id/opened', auth, c.markOpened);

module.exports = router;

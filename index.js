require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
// Import routes
const authRoutes = require('./src/modules/auth/auth.routes');
const userRoutes = require('./src/modules/users/user.routes');
const bookmarkRoutes = require('./src/modules/bookmarks/bookmark.routes');
const newsRoutes = require('./src/modules/news/news.routes');
const reactionRoutes = require('./src/modules/reactions/reaction.routes');
const geminiRoutes = require('./src/modules/chat/gemini.routes');
const feedRoutes = require('./src/modules/feed/feed.routes');
const personalizationRoutes = require('./src/modules/personalization/personalization.routes');
const storyRoutes = require('./src/modules/stories/story.routes');
const chatRoutes = require('./src/modules/chat/chat.routes');
const notifyRoutes = require('./src/modules/notify/notify.routes');
const verifyRoutes = require('./src/modules/verify/verify.routes');
const { getSharePage } = require('./src/modules/share/share.controller');
const passport = require('passport');
const { connectToDB } = require('./src/config/db');

// Import controllers
const { verifyEmail } = require('./src/modules/auth/auth.controller');

// Import middleware
const { errorHandler } = require('./src/middleware/error');

const app = express();

// Security middleware
app.use(helmet({
    contentSecurityPolicy: false, // Disable CSP for Vercel
}));
// Never compress Server-Sent Events: compression buffers, which defeats streaming.
app.use(compression({
    filter: (req, res) => !String(res.getHeader('Content-Type') || '').includes('text/event-stream') && compression.filter(req, res),
}));

// Rate limiting
app.set('trust proxy', 1);

const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    // Per IP. 100 was too low once the app pages feeds, batches events every
    // ~20s and streams chat; mobile carriers also put many users behind one IP.
    max: Number(process.env.RATE_LIMIT_PER_15MIN) || 300,
    message: {
        success: false,
        message: 'Too many requests from this IP, please try again later.'
    }
});
app.use(limiter);

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Logging
if (process.env.NODE_ENV === 'development') {
    app.use(morgan('dev'));
}

// Database connection with better error handling for Vercel
app.use(async (req, res, next) => {
    try {
        await connectToDB();   // cheap on warm invocations; reuses pool
        return next();
    } catch (err) {
        return res.status(503).json({
            success: false,
            message: 'Database unavailable',
            error: err.message,
        });
    }
});

// Passport configuration
require('./src/config/passport');
app.use(passport.initialize());

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/bookmarks', bookmarkRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/reactions', reactionRoutes);
app.use('/api/gemini', geminiRoutes);
app.use('/api/feed', feedRoutes);
app.use('/api/stories', storyRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/verify', verifyRoutes);
app.use('/api', personalizationRoutes);
app.use('/api', notifyRoutes);

// Health check
app.get('/api/health', (req, res) => {
    res.json({
        success: true,
        status: 'OK',
        message: 'NewsAI Backend is running',
        timestamp: new Date().toISOString()
    });
});

// Root route for testing
app.get('/', (req, res) => {
    res.json({
        success: true,
        message: 'NewsAI Backend API',
        version: '1.0.0'
    });
});

// Email verification route
app.get('/auth/verify-email', verifyEmail);

// Shared article links: web page with link-preview tags (opens the app via App Links).
app.get('/n/:id', getSharePage);

// App Links / Universal Links association files.
const { assetLinksHandler, aasaHandler } = require('./src/modules/share/wellKnown');
app.get('/.well-known/assetlinks.json', assetLinksHandler);
app.get('/.well-known/apple-app-site-association', aasaHandler);

// Error handling middleware (must be last)
app.use(errorHandler);

// 404 handler
app.use('*', (req, res) => {
    res.status(404).json({
        success: false,
        message: 'Route not found'
    });
});

// For Vercel serverless functions
module.exports = app;
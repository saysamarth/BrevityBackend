require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
// Import routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/user');
const bookmarkRoutes = require('./routes/bookmark');
const newsRoutes = require('./routes/news');
const reactionRoutes = require('./routes/reactions');
const geminiRoutes = require('./routes/gemini');
const feedRoutes = require('./routes/feed');
const passport = require('passport');
const { connectToDB } = require('./config/db');

// Import controllers
const { verifyEmail } = require('./controllers/auth');

// Import middleware
const { errorHandler } = require('./middleware/error');

const app = express();

// Security middleware
app.use(helmet({
    contentSecurityPolicy: false, // Disable CSP for Vercel
}));
app.use(compression());

// Rate limiting
app.set('trust proxy', 1);

const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit each IP to 100 requests per windowMs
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
require('./config/passport');
app.use(passport.initialize());

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/bookmarks', bookmarkRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/reactions', reactionRoutes);
app.use('/api/gemini', geminiRoutes);
app.use('/api/feed', feedRoutes);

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
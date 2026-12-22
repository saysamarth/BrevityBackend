/** After authMiddleware: allow only users with one of the given roles. */
function requireRole(...roles) {
    return (req, res, next) => {
        if (req.user && roles.includes(req.user.role)) return next();
        return res.status(403).json({ success: false, message: 'Not allowed' });
    };
}

module.exports = { requireRole };

const jwt = require('jsonwebtoken');
const SECRET = process.env.JWT_SECRET || 'rooman-erp-secret-2026';

function authenticate(req, res, next) {
  const auth = req.headers.authorization;
  // Prefer the Authorization header; fall back to a ?token= query param so that
  // file downloads opened directly in a new browser tab (window.open, which
  // cannot set headers) — e.g. invoice/receipt PDFs — still authenticate.
  let token = null;
  if (auth && auth.startsWith('Bearer ')) token = auth.split(' ')[1];
  else if (req.query && req.query.token) token = String(req.query.token);
  if (!token) return res.status(401).json({ error: 'No token provided' });
  try {
    req.user = jwt.verify(token, SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'Insufficient permissions' });
    next();
  };
}

module.exports = { authenticate, requireRole };

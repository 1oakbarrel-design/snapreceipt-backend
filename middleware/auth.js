const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) { console.error('FATAL: JWT_SECRET missing in middleware'); }
const { userQ, rtQ } = require('../utils/database');
const crypto = require('crypto');

function safeUser(user) {
  if (!user) return null;
  const { password_hash, reset_token, reset_token_expires, stripe_customer_id, stripe_subscription_id, ai_calls_today, ai_calls_date, ...safe } = user;
  return safe;
}

function requireAuth(req, res, next) {
  try {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required', code: 'NO_TOKEN' });
    const decoded = jwt.verify(h.split(' ')[1], process.env.JWT_SECRET);
    const user = userQ.byId.get(decoded.userId);
    if (!user) return res.status(401).json({ error: 'User not found' });
    userQ.updateLastSeen.run(user.id);
    req.user = safeUser(user);
    next();
  } catch(e) {
    if (e.name === 'TokenExpiredError') return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    res.status(401).json({ error: 'Invalid token', code: 'INVALID_TOKEN' });
  }
}

function generateToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '15m' });
}

function generateRefreshToken(userId) {
  const raw = crypto.randomBytes(48).toString('hex');
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const expires = new Date(Date.now() + 90 * 86400000).toISOString();
  const id = crypto.randomBytes(16).toString('hex');
  rtQ.create.run(id, userId, hash, expires);
  return raw;
}

function rotateRefreshToken(raw) {
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const stored = rtQ.find.get(hash);
  if (!stored) throw new Error('Invalid or expired refresh token');
  rtQ.use.run(stored.id);
  const newAccess = generateToken(stored.user_id);
  const newRefresh = generateRefreshToken(stored.user_id);
  return { access: newAccess, refresh: newRefresh, userId: stored.user_id };
}

module.exports = { requireAuth, generateToken, generateRefreshToken, rotateRefreshToken, safeUser };

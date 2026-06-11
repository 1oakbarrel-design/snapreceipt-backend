const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const rateLimit = require('express-rate-limit');
const { db, userQ, rtQ } = require('../utils/database');
const { generateToken, generateRefreshToken, rotateRefreshToken, requireAuth, safeUser } = require('../middleware/auth');

const router = express.Router();
const authLimiter = rateLimit({ windowMs: 15*60*1000, max: 5 });
const signupLimiter = rateLimit({ windowMs: 60*60*1000, max: 5, keyGenerator: req => req.ip });

router.post('/signup', signupLimiter, async (req, res) => {
  try {
    const { email, password, name, business_name, gdpr_consent } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    if (!gdpr_consent) return res.status(400).json({ error: 'Please agree to the Privacy Policy' });
    const cleanEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return res.status(400).json({ error: 'Invalid email' });
    if (userQ.byEmail.get(cleanEmail)) return res.status(409).json({ error: 'Email already registered' });

    const userId = uuidv4();
    userQ.create.run(userId, cleanEmail, await bcrypt.hash(password, 12),
      name ? String(name).substring(0, 100) : null,
      business_name ? String(business_name).substring(0, 200) : null,
      1, new Date().toISOString()
    );

    // Verification email
    const verifyToken = crypto.randomBytes(32).toString('hex');
    try { require('../utils/database').db.prepare('UPDATE users SET reset_token=?,reset_token_expires=? WHERE id=?').run(verifyToken, new Date(Date.now()+86400000).toISOString(), userId); } catch(e) {}

    const user = userQ.byId.get(userId);
    res.status(201).json({
      token: generateToken(userId),
      refresh_token: generateRefreshToken(userId),
      user: safeUser(user)
    });
  } catch(e) { console.error('Signup:', e); res.status(500).json({ error: 'Signup failed' }); }
});

router.post('/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
    const user = userQ.byEmail.get(email.trim().toLowerCase());
    const DUMMY = '$2a$12$dummy.hash.to.prevent.timing.attacks.on.nonexistent.users';
    const match = await bcrypt.compare(password, user ? user.password_hash : DUMMY);
    if (!user || !match) return res.status(401).json({ error: 'Invalid email or password' });
    res.json({
      token: generateToken(user.id),
      refresh_token: generateRefreshToken(user.id),
      user: safeUser(user)
    });
  } catch(e) { res.status(500).json({ error: 'Login failed' }); }
});

router.post('/refresh', rateLimit({ windowMs: 15*60*1000, max: 20 }), async (req, res) => {
  try {
    const { refresh_token } = req.body;
    if (!refresh_token) return res.status(400).json({ error: 'refresh_token required' });
    const { access, refresh, userId } = rotateRefreshToken(refresh_token);
    res.json({ token: access, refresh_token: refresh, user: safeUser(userQ.byId.get(userId)) });
  } catch(e) { res.status(401).json({ error: 'Invalid or expired refresh token' }); }
});

router.post('/logout', requireAuth, (req, res) => {
  try { rtQ.revokeAll.run(req.user.id); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: 'Logout failed' }); }
});

router.get('/me', requireAuth, (req, res) => res.json({ user: req.user }));

router.patch('/settings', requireAuth, async (req, res) => {
  try {
    const { name, business_name, currency } = req.body;
    userQ.updateSettings.run(
      name ? String(name).substring(0, 100) : req.user.name,
      business_name ? String(business_name).substring(0, 200) : req.user.business_name,
      currency ? String(currency).substring(0, 3).toUpperCase() : req.user.currency,
      req.user.id
    );
    res.json({ user: safeUser(userQ.byId.get(req.user.id)) });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

router.post('/forgot-password', authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    const user = email ? userQ.byEmail.get(email.trim().toLowerCase()) : null;
    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      userQ.setResetToken.run(token, user.email);
    }
    res.json({ message: 'If an account exists, a reset link has been sent.' });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

router.post('/reset-password', authLimiter, async (req, res) => {
  try {
    const { token, password } = req.body;
    if (!token || !password || password.length < 8) return res.status(400).json({ error: 'Valid token and password required' });
    const user = userQ.byResetToken.get(token);
    if (!user) return res.status(400).json({ error: 'Invalid or expired link' });
    userQ.clearResetToken.run(await bcrypt.hash(password, 12), user.id);
    rtQ.revokeAll.run(user.id);
    res.json({ message: 'Password updated. Sign in with your new password.' });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

router.get('/verify-email', async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.redirect(`${process.env.FRONTEND_URL}?verify=invalid`);
    const user = userQ.byResetToken.get(token);
    if (!user) return res.redirect(`${process.env.FRONTEND_URL}?verify=expired`);
    userQ.setEmailVerified.run(user.id);
    res.redirect(`${process.env.FRONTEND_URL}?verify=success`);
  } catch(e) { res.redirect(`${process.env.FRONTEND_URL}?verify=error`); }
});

router.post('/export-data', requireAuth, (req, res) => {
  try {
    const { receiptQ } = require('../utils/database');
    const user = userQ.byId.get(req.user.id);
    const receipts = receiptQ.byDateRange.all(req.user.id, '2000-01-01', '2099-12-31');
    res.setHeader('Content-Disposition', 'attachment; filename="my-snapreceipt-data.json"');
    res.json({ account: { email: user.email, name: user.name, created_at: user.created_at }, receipts, exported_at: new Date().toISOString() });
  } catch(e) { res.status(500).json({ error: 'Export failed' }); }
});

router.delete('/account', requireAuth, rateLimit({ windowMs: 60*60*1000, max: 3, message: { error: 'Too many attempts' } }), async (req, res) => {
  try {
    const { password } = req.body;
    const user = userQ.byId.get(req.user.id);
    if (!await bcrypt.compare(password, user.password_hash)) return res.status(401).json({ error: 'Incorrect password' });
    if (user.stripe_subscription_id) {
      try { await require('stripe')(process.env.STRIPE_SECRET_KEY).subscriptions.cancel(user.stripe_subscription_id); } catch(e) {}
    }
    rtQ.revokeAll.run(req.user.id);
    db.prepare('DELETE FROM receipts WHERE user_id=?').run(req.user.id);
    db.prepare('DELETE FROM categories WHERE user_id=?').run(req.user.id);
    db.prepare('DELETE FROM refresh_tokens WHERE user_id=?').run(req.user.id);
    db.prepare('DELETE FROM users WHERE id=?').run(req.user.id);
    res.json({ message: 'Account permanently deleted.' });
  } catch(e) { res.status(500).json({ error: 'Deletion failed' }); }
});

router.post('/admin/activate', async (req, res) => {
  try {
    const { email, secret } = req.body;
    const ADMIN_SECRET = process.env.ADMIN_SECRET || 'raj2025';
    if (secret !== ADMIN_SECRET) return res.status(403).json({ error: 'Invalid secret' });
    const user = userQ.byEmail.get((email || '').toLowerCase());
    if (!user) return res.status(404).json({ error: 'User not found' });
    db.prepare("UPDATE users SET is_admin=1,is_pro=1,plan='lifetime',subscription_status='lifetime' WHERE id=?").run(user.id);
    res.json({ success: true, message: `Admin + lifetime access granted to ${email}` });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

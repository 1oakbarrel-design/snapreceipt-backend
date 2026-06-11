const Database = require('better-sqlite3');
const path = require('path');
const db = new Database(path.join(__dirname, '..', 'data.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT,
    business_name TEXT,
    currency TEXT DEFAULT 'USD',
    is_pro INTEGER DEFAULT 0,
    is_admin INTEGER DEFAULT 0,
    plan TEXT DEFAULT 'free',
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    subscription_status TEXT DEFAULT 'inactive',
    subscription_end_date TEXT,
    email_verified INTEGER DEFAULT 0,
    reset_token TEXT,
    reset_token_expires TEXT,
    gdpr_consent INTEGER DEFAULT 0,
    gdpr_consent_date TEXT,
    ai_calls_today INTEGER DEFAULT 0,
    ai_calls_date TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    last_seen TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    merchant TEXT,
    date TEXT,
    total REAL,
    tax REAL DEFAULT 0,
    tip REAL DEFAULT 0,
    currency TEXT DEFAULT 'USD',
    category TEXT DEFAULT 'Other',
    payment_method TEXT,
    items TEXT DEFAULT '[]',
    notes TEXT,
    is_business INTEGER DEFAULT 0,
    is_deductible INTEGER DEFAULT 0,
    image_base64 TEXT,
    raw_text TEXT,
    confidence REAL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT DEFAULT '#C9A84C',
    icon TEXT DEFAULT 'folder',
    is_business INTEGER DEFAULT 0,
    budget REAL,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS processed_webhooks (
    id TEXT PRIMARY KEY,
    processed_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS refresh_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    expires_at TEXT NOT NULL,
    used INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_receipts_user ON receipts(user_id);
  CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(date DESC);
  CREATE INDEX IF NOT EXISTS idx_rt_hash ON refresh_tokens(token_hash);
`);

const userQ = {
  create: db.prepare('INSERT INTO users (id,email,password_hash,name,business_name,gdpr_consent,gdpr_consent_date) VALUES (?,?,?,?,?,?,?)'),
  byEmail: db.prepare('SELECT * FROM users WHERE email=?'),
  byId: db.prepare('SELECT * FROM users WHERE id=?'),
  byResetToken: db.prepare("SELECT * FROM users WHERE reset_token=? AND reset_token_expires > datetime('now')"),
  updateLastSeen: db.prepare("UPDATE users SET last_seen=datetime('now') WHERE id=?"),
  updatePro: db.prepare('UPDATE users SET is_pro=?,plan=?,stripe_customer_id=?,stripe_subscription_id=?,subscription_status=?,subscription_end_date=? WHERE id=?'),
  deactivatePro: db.prepare("UPDATE users SET is_pro=0,plan='free',subscription_status='cancelled' WHERE stripe_subscription_id=?"),
  setEmailVerified: db.prepare('UPDATE users SET email_verified=1,reset_token=NULL,reset_token_expires=NULL WHERE id=?'),
  setResetToken: db.prepare("UPDATE users SET reset_token=?,reset_token_expires=datetime('now','+1 hour') WHERE email=?"),
  clearResetToken: db.prepare('UPDATE users SET reset_token=NULL,reset_token_expires=NULL,password_hash=? WHERE id=?'),
  updateSettings: db.prepare('UPDATE users SET name=?,business_name=?,currency=? WHERE id=?'),
  incrementAiCalls: db.prepare("UPDATE users SET ai_calls_today=CASE WHEN ai_calls_date=date('now') THEN ai_calls_today+1 ELSE 1 END,ai_calls_date=date('now') WHERE id=?"),
};

const receiptQ = {
  create: db.prepare('INSERT INTO receipts (id,user_id,merchant,date,total,tax,tip,currency,category,payment_method,items,notes,is_business,is_deductible,image_base64,raw_text,confidence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
  byId: db.prepare('SELECT * FROM receipts WHERE id=? AND user_id=?'),
  byUser: db.prepare('SELECT id,merchant,date,total,category,is_business,is_deductible,currency,created_at FROM receipts WHERE user_id=? ORDER BY date DESC,created_at DESC LIMIT ?'),
  byMonth: db.prepare("SELECT * FROM receipts WHERE user_id=? AND strftime('%Y-%m',date)=? ORDER BY date DESC LIMIT 500"),
  byCategory: db.prepare('SELECT category,SUM(total) as total,COUNT(*) as count FROM receipts WHERE user_id=? AND date>=? AND date<=? GROUP BY category ORDER BY total DESC'),
  byDateRange: db.prepare('SELECT * FROM receipts WHERE user_id=? AND date>=? AND date<=? ORDER BY date DESC LIMIT 5000'),
  monthlyTotals: db.prepare("SELECT strftime('%Y-%m',date) as month,SUM(total) as total,SUM(CASE WHEN is_business=1 THEN total ELSE 0 END) as business_total,COUNT(*) as count FROM receipts WHERE user_id=? AND date>=date('now','-12 months') GROUP BY month ORDER BY month DESC"),
  taxSummary: db.prepare('SELECT category,SUM(total) as total,SUM(CASE WHEN is_deductible=1 THEN total ELSE 0 END) as deductible,COUNT(*) as count FROM receipts WHERE user_id=? AND date>=? AND date<=? GROUP BY category'),
  update: db.prepare('UPDATE receipts SET merchant=?,date=?,total=?,tax=?,tip=?,category=?,notes=?,is_business=?,is_deductible=? WHERE id=? AND user_id=?'),
  delete: db.prepare('DELETE FROM receipts WHERE id=? AND user_id=?'),
  search: db.prepare('SELECT id,merchant,date,total,category,is_business FROM receipts WHERE user_id=? AND (merchant LIKE ? OR category LIKE ? OR notes LIKE ?) ORDER BY date DESC LIMIT 30'),
  freeCount: db.prepare("SELECT COUNT(*) as count FROM receipts WHERE user_id=? AND created_at > datetime('now','-30 days')"),
};

const categoryQ = {
  all: db.prepare("SELECT * FROM categories WHERE user_id=? OR user_id='system' ORDER BY is_business,name"),
  create: db.prepare('INSERT OR IGNORE INTO categories (id,user_id,name,color,icon,is_business,budget) VALUES (?,?,?,?,?,?,?)'),
};

const webhookQ = {
  seen: db.prepare('SELECT id FROM processed_webhooks WHERE id=?'),
  record: db.prepare('INSERT OR IGNORE INTO processed_webhooks (id) VALUES (?)'),
};

const rtQ = {
  create: db.prepare('INSERT INTO refresh_tokens (id,user_id,token_hash,expires_at) VALUES (?,?,?,?)'),
  find: db.prepare("SELECT * FROM refresh_tokens WHERE token_hash=? AND used=0 AND expires_at > datetime('now')"),
  use: db.prepare('UPDATE refresh_tokens SET used=1 WHERE id=?'),
  revokeAll: db.prepare('UPDATE refresh_tokens SET used=1 WHERE user_id=?'),
};

// Safe migrations for existing installs
try { db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0"); } catch(e) {}

// Seed system categories
try {
  const ins = db.prepare('INSERT OR IGNORE INTO categories (id,user_id,name,color,icon,is_business) VALUES (?,?,?,?,?,?)');
  db.transaction(() => [
    ['sys-food','system','Food & Dining','#E03030','restaurant',0],
    ['sys-transport','system','Transportation','#2878D8','car',0],
    ['sys-shopping','system','Shopping','#9B59B6','shopping-bag',0],
    ['sys-health','system','Health & Medical','#28A84A','heart',0],
    ['sys-entertainment','system','Entertainment','#E67E22','film',0],
    ['sys-travel','system','Travel','#1ABC9C','plane',0],
    ['sys-utilities','system','Utilities','#95A5A6','zap',0],
    ['sys-other','system','Other','#7F8C8D','folder',0],
    ['sys-office','system','Office Supplies','#C9A84C','paperclip',1],
    ['sys-software','system','Software & Subscriptions','#3498DB','monitor',1],
    ['sys-meals-biz','system','Meals (Business)','#F39C12','coffee',1],
    ['sys-travel-biz','system','Travel (Business)','#27AE60','briefcase',1],
    ['sys-equipment','system','Equipment','#8E44AD','tool',1],
    ['sys-marketing','system','Marketing & Advertising','#E74C3C','trending-up',1],
    ['sys-professional','system','Professional Services','#2C3E50','users',1],
    ['sys-vehicle','system','Vehicle & Mileage','#E67E22','truck',1],
  ].forEach(r => ins.run(...r)))();
} catch(e) {}

module.exports = { db, userQ, receiptQ, categoryQ, webhookQ, rtQ };

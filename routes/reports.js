const express = require('express');
const rateLimit = require('express-rate-limit');
const { requireAuth } = require('../middleware/auth');
const { userQ, receiptQ } = require('../utils/database');

const router = express.Router();

// GET /reports/dashboard - main stats
router.get('/dashboard', requireAuth, (req, res) => {
  try {
    const user = userQ.byId.get(req.user.id);
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0];
    const yearStart = new Date(now.getFullYear(), 0, 1).toISOString().split('T')[0];

    const monthlySpend = receiptQ.byCategory.all(req.user.id, monthStart, monthEnd);
    const monthTotal = monthlySpend.reduce((s, c) => s + c.total, 0);
    const trend = receiptQ.monthlyTotals.all(req.user.id);
    const ytdSpend = receiptQ.byCategory.all(req.user.id, yearStart, monthEnd);
    const ytdTotal = ytdSpend.reduce((s, c) => s + c.total, 0);
    const ytdBusiness = ytdSpend.filter(c => true).reduce((s, c) => s + c.total, 0); // simplified

    res.json({
      this_month: { total: monthTotal, by_category: monthlySpend, start: monthStart, end: monthEnd },
      ytd: { total: ytdTotal },
      trend,
      currency: user.currency || 'USD',
      is_pro: !!user.is_pro,
    });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /reports/tax?year=2024
router.get('/tax', requireAuth, (req, res) => {
  try {
    const user = userQ.byId.get(req.user.id);
    if (!user.is_pro) return res.status(403).json({ error: 'Tax reports require Pro', code: 'PRO_REQUIRED' });
    const year = /^\d{4}$/.test(req.query.year) ? req.query.year : new Date().getFullYear().toString();
    const start = `${year}-01-01`;
    const end = `${year}-12-31`;
    const summary = receiptQ.taxSummary.all(req.user.id, start, end);
    const totalSpend = receiptQ.byCategory.all(req.user.id, start, end);
    const totalDeductible = summary.reduce((s, c) => s + (c.deductible || 0), 0);
    const totalSpendAmt = totalSpend.reduce((s, c) => s + c.total, 0);
    res.json({ year, summary, total_spend: totalSpendAmt, total_deductible: totalDeductible, currency: user.currency || 'USD' });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /reports/export?format=csv&year=2024
router.get('/export', requireAuth, async (req, res) => {
  try {
    const user = userQ.byId.get(req.user.id);
    if (!user.is_pro) return res.status(403).json({ error: 'Export requires Pro', code: 'PRO_REQUIRED' });
    const year = /^\d{4}$/.test(req.query.year) ? req.query.year : new Date().getFullYear().toString();
    const receipts = receiptQ.byDateRange.all(req.user.id, `${year}-01-01`, `${year}-12-31`);

    if (req.query.format === 'csv') {
      const rows = [
        ['Date','Merchant','Total','Tax','Tip','Category','Payment Method','Business','Deductible','Notes'].join(','),
        ...receipts.map(r => [
          r.date, `"${(r.merchant||'').replace(/"/g,'""')}"`,
          r.total, r.tax, r.tip,
          `"${(r.category||'').replace(/"/g,'""')}"`,
          `"${(r.payment_method||'').replace(/"/g,'""')}"`,
          r.is_business ? 'Yes' : 'No',
          r.is_deductible ? 'Yes' : 'No',
          `"${(r.notes||'').replace(/"/g,'""')}"`
        ].join(','))
      ].join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="snapreceipt-${year}.csv"`);
      return res.send(rows);
    }

    res.json({ receipts: receipts.map(r => ({ ...r, items: JSON.parse(r.items || '[]') })) });
  } catch(e) { res.status(500).json({ error: 'Export failed' }); }
});

module.exports = router;

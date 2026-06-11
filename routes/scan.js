const express = require('express');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const fetch = require('node-fetch');
const { requireAuth } = require('../middleware/auth');
const { userQ, receiptQ } = require('../utils/database');

const router = express.Router();
const limiter = rateLimit({ windowMs: 60000, max: 20 });
const FREE_LIMIT = 5; // receipts per month free — enough to see value, creates urgency

const SYSTEM_PROMPT = `You are a receipt scanning AI. Extract data from receipt images and return ONLY valid JSON.

Return this exact structure:
{
  "merchant": "Store name",
  "date": "YYYY-MM-DD",
  "total": 0.00,
  "tax": 0.00,
  "tip": 0.00,
  "currency": "USD",
  "payment_method": "Visa/Cash/etc or null",
  "category": "Food & Dining|Transportation|Shopping|Health & Medical|Entertainment|Travel|Utilities|Office Supplies|Software & Subscriptions|Meals (Business)|Travel (Business)|Equipment|Marketing & Advertising|Professional Services|Vehicle & Mileage|Other",
  "items": [{"name": "item name", "quantity": 1, "price": 0.00}],
  "is_business": false,
  "confidence": 0.95,
  "raw_text": "brief summary of what was on receipt"
}

Rules:
- date must be YYYY-MM-DD format, use today if unclear
- total must be a number, not a string
- confidence: 0-1, how confident you are in the extraction
- category: pick the single best match from the list
- is_business: true if receipt looks like a business expense
- Return ONLY the JSON object, no markdown, no explanation`;

router.post('/scan', limiter, requireAuth, async (req, res) => {
  try {
    const { image_base64, mime_type } = req.body;
    if (!image_base64) return res.status(400).json({ error: 'image_base64 required' });

    // Validate base64
    if (typeof image_base64 !== 'string' || image_base64.length < 100) {
      return res.status(400).json({ error: 'Invalid image data' });
    }

    // Validate MIME type
    const ALLOWED = ['image/jpeg','image/jpg','image/png','image/webp','image/heic'];
    const safeMime = ALLOWED.includes(mime_type) ? mime_type : 'image/jpeg';

    // Size check
    const sizeBytes = Buffer.byteLength(image_base64, 'base64');
    if (sizeBytes > 8 * 1024 * 1024) return res.status(400).json({ error: 'Image too large. Max 8MB.' });

    // Free tier limit
    const user = userQ.byId.get(req.user.id);
    if (!user.is_pro) {
      const monthCount = receiptQ.freeCount.get(user.id);
      if (monthCount.count >= FREE_LIMIT) {
        return res.status(403).json({ error: 'You\'ve used your 5 free receipts this month. Upgrade to Pro for unlimited scanning.', code: 'LIMIT_REACHED', limit: FREE_LIMIT, used: monthCount.count });
      }
    }

    // Check AI daily limit
    userQ.incrementAiCalls.run(user.id);

    // Call Claude Haiku
    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1000,
        system: SYSTEM_PROMPT,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: safeMime, data: image_base64 } },
            { type: 'text', text: 'Extract all receipt data from this image. Return JSON only.' }
          ]
        }]
      })
    });

    if (!aiRes.ok) throw new Error('AI service unavailable');
    const aiData = await aiRes.json();
    const raw = aiData.content.map(b => b.text || '').join('').replace(/```json|```/g, '').trim();

    let parsed;
    try { parsed = JSON.parse(raw); }
    catch(e) { return res.status(422).json({ error: 'Could not read this receipt. Try a clearer photo.' }); }

    // Validate and sanitize
    const today = new Date().toISOString().split('T')[0];
    const receipt = {
      id: uuidv4(),
      user_id: user.id,
      merchant: String(parsed.merchant || 'Unknown').substring(0, 200),
      date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : today,
      total: Math.abs(parseFloat(parsed.total) || 0),
      tax: Math.abs(parseFloat(parsed.tax) || 0),
      tip: Math.abs(parseFloat(parsed.tip) || 0),
      currency: String(parsed.currency || user.currency || 'USD').substring(0, 3).toUpperCase(),
      category: String(parsed.category || 'Other').substring(0, 100),
      payment_method: parsed.payment_method ? String(parsed.payment_method).substring(0, 50) : null,
      items: JSON.stringify(Array.isArray(parsed.items) ? parsed.items.slice(0, 50) : []),
      notes: null,
      is_business: parsed.is_business ? 1 : 0,
      is_deductible: parsed.is_business ? 1 : 0,
      image_base64: user.is_pro ? image_base64 : null, // Only store image for Pro users
      raw_text: parsed.raw_text ? String(parsed.raw_text).substring(0, 500) : null,
      confidence: Math.min(1, Math.max(0, parseFloat(parsed.confidence) || 0.5)),
    };

    receiptQ.create.run(
      receipt.id, receipt.user_id, receipt.merchant, receipt.date,
      receipt.total, receipt.tax, receipt.tip, receipt.currency,
      receipt.category, null, receipt.payment_method, receipt.items,
      receipt.notes, receipt.is_business, receipt.is_deductible,
      receipt.image_base64, receipt.raw_text, receipt.confidence
    );

    res.json({
      receipt_id: receipt.id,
      merchant: receipt.merchant,
      date: receipt.date,
      total: receipt.total,
      tax: receipt.tax,
      tip: receipt.tip,
      currency: receipt.currency,
      category: receipt.category,
      payment_method: receipt.payment_method,
      items: parsed.items || [],
      is_business: !!receipt.is_business,
      confidence: receipt.confidence,
      is_pro: !!user.is_pro,
    });
  } catch(e) {
    console.error('Scan:', e.message);
    res.status(500).json({ error: 'Scan failed. Please try again.' });
  }
});

// GET /scan/history
router.get('/history', requireAuth, (req, res) => {
  try {
    const user = userQ.byId.get(req.user.id);
    const limit = user.is_pro ? 500 : 15; // Show last 15 for free - enough to see value
    const receipts = receiptQ.byUser.all(req.user.id, limit);
    res.json({ receipts, is_pro: !!user.is_pro });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /scan/:id
router.get('/:id', requireAuth, (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid receipt ID' });
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid ID' });
    const receipt = receiptQ.byId.get(req.params.id, req.user.id);
    if (!receipt) return res.status(404).json({ error: 'Receipt not found' });
    res.json({ receipt: { ...receipt, items: JSON.parse(receipt.items || '[]') } });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// PATCH /scan/:id
router.patch('/:id', requireAuth, (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid receipt ID' });
    const { merchant, date, total, tax, tip, category, notes, is_business, is_deductible } = req.body;
    const existing = receiptQ.byId.get(req.params.id, req.user.id);
    if (!existing) return res.status(404).json({ error: 'Receipt not found' });
    receiptQ.update.run(
      merchant ?? existing.merchant,
      date ?? existing.date,
      parseFloat(total ?? existing.total),
      parseFloat(tax ?? existing.tax),
      parseFloat(tip ?? existing.tip),
      category ?? existing.category,
      notes ?? existing.notes,
      is_business !== undefined ? (is_business ? 1 : 0) : existing.is_business,
      is_deductible !== undefined ? (is_deductible ? 1 : 0) : existing.is_deductible,
      req.params.id, req.user.id
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// DELETE /scan/:id
router.delete('/:id', requireAuth, (req, res) => {
  try {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid receipt ID' });
    receiptQ.delete.run(req.params.id, req.user.id);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

// GET /scan/search?q=
router.get('/search', requireAuth, (req, res) => {
  try {
    const rawQ = String(req.query.q || '').substring(0, 100).replace(/[%_]/g, ''); // cap length, escape wildcards
    const q = '%' + rawQ + '%';
    const results = receiptQ.search.all(req.user.id, q, q, q);
    res.json({ results });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

module.exports = router;

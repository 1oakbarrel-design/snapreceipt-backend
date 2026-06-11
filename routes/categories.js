const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { requireAuth } = require('../middleware/auth');
const { categoryQ } = require('../utils/database');
const router = express.Router();

router.get('/', requireAuth, (req, res) => {
  try { res.json({ categories: categoryQ.all.all(req.user.id) }); }
  catch(e) { res.status(500).json({ error: 'Failed' }); }
});

router.post('/', requireAuth, (req, res) => {
  try {
    const { name, color, icon, is_business, budget } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });
    const id = uuidv4();
    categoryQ.create.run(id, req.user.id, String(name).substring(0,50), color||'#C9A84C', icon||'folder', is_business?1:0, budget||null);
    res.json({ id, name, color, icon, is_business: !!is_business });
  } catch(e) { res.status(500).json({ error: 'Failed' }); }
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
router.use(authenticate);

const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

router.get('/', async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const state = req.query.state || null;
    let rows;
    if (state) {
      rows = await db.prepare('SELECT * FROM holidays WHERE year=? AND state=? ORDER BY date').all(year, state);
    } else {
      rows = await db.prepare('SELECT * FROM holidays WHERE year=? ORDER BY state, date').all(year);
    }
    const withDay = rows.map(h => ({ ...h, day: DAYS[new Date(h.date + 'T00:00:00').getDay()] }));
    res.json(withDay);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/dates', async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const state = req.query.state || null;
    let rows;
    if (state) {
      rows = await db.prepare('SELECT date FROM holidays WHERE year=? AND state=?').all(year, state);
    } else {
      rows = await db.prepare('SELECT date FROM holidays WHERE year=?').all(year);
    }
    res.json(rows.map(r => r.date));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/years', async (req, res) => {
  try {
    const rows = await db.prepare('SELECT DISTINCT year FROM holidays ORDER BY year DESC').all();
    res.json(rows.map(r => r.year));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { name, date, state } = req.body;
    if (!name || !date) return res.status(400).json({ error: 'name and date are required' });
    if (!state || !state.trim()) return res.status(400).json({ error: 'state is required' });
    const year = parseInt(date.slice(0, 4));
    const r = await db.prepare('INSERT INTO holidays (name,date,year,state) VALUES (?,?,?,?)').run(name.trim(), date, year, state.trim());
    res.status(201).json({ id: r.lastInsertRowid, message: 'Holiday added' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { name, date, state } = req.body;
    const year = date ? parseInt(date.slice(0, 4)) : null;
    const stateVal = (state && state.trim()) ? state.trim() : null;
    const r = await db.prepare('UPDATE holidays SET name=COALESCE(?,name), date=COALESCE(?,date), year=COALESCE(?,year), state=COALESCE(?,state) WHERE id=?')
      .run(name||null, date||null, year, stateVal, req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ message: 'Holiday updated' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const r = await db.prepare('DELETE FROM holidays WHERE id=?').run(req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ message: 'Holiday deleted' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

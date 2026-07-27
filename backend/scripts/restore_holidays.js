const fs = require('fs');
const path = require('path');
const content = `const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
router.use(authenticate);

const DAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

router.get('/', (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const state = req.query.state || null;
    let rows;
    if (state) {
      rows = db.prepare("SELECT * FROM holidays WHERE year=? AND (state IS NULL OR state=?) ORDER BY date").all(year, state);
    } else {
      rows = db.prepare('SELECT * FROM holidays WHERE year=? ORDER BY date').all(year);
    }
    const withDay = rows.map(h => ({ ...h, day: DAYS[new Date(h.date + 'T00:00:00').getDay()] }));
    res.json(withDay);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/dates', (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const state = req.query.state || null;
    let rows;
    if (state) {
      rows = db.prepare("SELECT date FROM holidays WHERE year=? AND (state IS NULL OR state=?)").all(year, state);
    } else {
      rows = db.prepare('SELECT date FROM holidays WHERE year=?').all(year);
    }
    res.json(rows.map(r => r.date));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/years', (req, res) => {
  try {
    const rows = db.prepare('SELECT DISTINCT year FROM holidays ORDER BY year DESC').all();
    res.json(rows.map(r => r.year));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireRole('admin', 'coordinator'), (req, res) => {
  try {
    const { name, date, type, state } = req.body;
    if (!name || !date) return res.status(400).json({ error: 'name and date are required' });
    const year = parseInt(date.slice(0, 4));
    if (!['national','optional','regional'].includes(type)) return res.status(400).json({ error: 'type must be national, optional, or regional' });
    const stateVal = (state && state.trim()) ? state.trim() : null;
    const r = db.prepare('INSERT INTO holidays (name,date,type,year,state) VALUES (?,?,?,?,?)').run(name.trim(), date, type, year, stateVal);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Holiday added' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', requireRole('admin', 'coordinator'), (req, res) => {
  try {
    const { name, date, type, state } = req.body;
    const year = date ? parseInt(date.slice(0, 4)) : null;
    const stateVal = (state && state.trim()) ? state.trim() : null;
    const r = db.prepare('UPDATE holidays SET name=COALESCE(?,name), date=COALESCE(?,date), type=COALESCE(?,type), year=COALESCE(?,year), state=? WHERE id=?')
      .run(name||null, date||null, type||null, year, stateVal, req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ message: 'Holiday updated' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requireRole('admin'), (req, res) => {
  try {
    const r = db.prepare('DELETE FROM holidays WHERE id=?').run(req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ message: 'Holiday deleted' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
`;
fs.writeFileSync(path.join(__dirname, 'routes', 'holidays.js'), content, 'utf8');
console.log('holidays.js restored OK');

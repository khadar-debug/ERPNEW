const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const router = express.Router();
router.use(authenticate);

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

router.get('/', async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const state = req.query.state || null;
    const rows = state
      ? await db.prepare('SELECT * FROM holidays WHERE year=? AND state=? ORDER BY date').all(year, state)
      : await db.prepare('SELECT * FROM holidays WHERE year=? ORDER BY state, date').all(year);
    res.json(rows.map(h => ({ ...h, day: DAYS[new Date(h.date + 'T00:00:00').getDay()] })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/dates', async (req, res) => {
  try {
    const year = parseInt(req.query.year) || new Date().getFullYear();
    const state = req.query.state || null;
    const rows = state
      ? await db.prepare('SELECT date FROM holidays WHERE year=? AND state=?').all(year, state)
      : await db.prepare('SELECT date FROM holidays WHERE year=?').all(year);
    res.json(rows.map(r => r.date));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/years', async (req, res) => {
  try {
    res.json((await db.prepare('SELECT DISTINCT year FROM holidays ORDER BY year DESC').all()).map(r => r.year));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/holidays/preview-impact?date=YYYY-MM-DD — dry run: which batches would
// be affected if this date were declared a holiday and cascaded, without writing
// anything. Lets the admin see the blast radius before committing to it.
router.get('/preview-impact', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { date } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    const { cascadeDateToBatches } = require('./sessions');
    const impact = await cascadeDateToBatches(date, null, { dryRun: true });
    res.json(impact);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST / — add a holiday. Optional cascade:true additionally suspends every
// affected batch's session(s) on that date and shifts their remaining classes
// forward — the same engine a manual per-module cancel-date uses — so an
// unplanned holiday declared after batches were already scheduled doesn't leave
// their calendars silently wrong.
router.post('/', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { name, date, state, cascade } = req.body;
    if (!name || !date) return res.status(400).json({ error: 'name and date are required' });
    if (!state || !state.trim()) return res.status(400).json({ error: 'state is required' });
    const year = parseInt(date.slice(0, 4));
    const { cascadeDateToBatches } = require('./sessions');

    let holidayId, impact = null;
    await db.exec('BEGIN');
    try {
      const r = await db.prepare('INSERT INTO holidays (name,date,year,state) VALUES (?,?,?,?)').run(name.trim(), date, year, state.trim());
      holidayId = r.lastInsertRowid;
      if (cascade) impact = await cascadeDateToBatches(date, `Public holiday: ${name.trim()}`, {});
      await db.exec('COMMIT');
    } catch (e) { await db.exec('ROLLBACK'); throw e; }

    res.status(201).json({
      id: holidayId,
      message: 'Holiday added' + (impact && impact.batchCount ? ` — ${impact.suspended} class(es) across ${impact.batchCount} batch(es) shifted` : ''),
      impact,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { name, date, state } = req.body;
    const year = date ? parseInt(date.slice(0, 4)) : null;
    const stateVal = (state && state.trim()) ? state.trim() : null;
    const r = await db.prepare('UPDATE holidays SET name=COALESCE(?,name), date=COALESCE(?,date), year=COALESCE(?,year), state=COALESCE(?,state) WHERE id=?')
      .run(name || null, date || null, year, stateVal, req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ message: 'Holiday updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const r = await db.prepare('DELETE FROM holidays WHERE id=?').run(req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ message: 'Holiday deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');

router.use(authenticate, requireRole('admin'));

// GET /api/audit?limit=50&user_id=&resource=&action=
router.get('/', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 500);
    const offset = parseInt(req.query.offset) || 0;

    // Columns are prefixed 'a.' because the display query joins users (whose own
    // created_at would otherwise make the date filter ambiguous).
    let where = [];
    let params = [];
    if (req.query.user_id) { where.push('a.user_id=?'); params.push(req.query.user_id); }
    if (req.query.resource) { where.push('a.resource=?'); params.push(req.query.resource); }
    if (req.query.action)   { where.push('a.action=?');   params.push(req.query.action); }
    // Date range: created_at is text 'YYYY-MM-DD HH:MM:SS', so lexicographic
    // comparison against day boundaries filters correctly. Dates are inclusive.
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.start || '')) { where.push('a.created_at >= ?'); params.push(req.query.start + ' 00:00:00'); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.end || ''))   { where.push('a.created_at <= ?'); params.push(req.query.end + ' 23:59:59'); }

    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    // Join the acting user's CURRENT name for display; user_email stays stored on the
    // row itself so entries survive the user being renamed or deleted.
    const rows = await db.prepare(`SELECT a.*, u.name AS user_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ${clause} ORDER BY a.created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    const total = (await db.prepare(`SELECT COUNT(*) as c FROM audit_logs a ${clause}`).get(...params)).c;
    res.json({ total, rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

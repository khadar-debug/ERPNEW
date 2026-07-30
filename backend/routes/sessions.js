const express = require('express');
const jwt = require('jsonwebtoken');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const router = express.Router();
const SECRET = require('../lib/secret');
router.use(authenticate);

router.get('/', async (req, res) => {
  try {
    const { batch_id, date, trainer_id } = req.query;
    let q = `SELECT s.*, b.name as batch_name,
      COALESCE(u.name, ub.name) as trainer_name,
      COALESCE(s.topic_covered, s.planned_topic) as display_topic,
      (SELECT COUNT(*) FROM attendance a WHERE a.session_id=s.id) as attendance_total,
      (SELECT COUNT(*) FROM attendance a WHERE a.session_id=s.id AND a.status='present') as attendance_present
      FROM sessions s
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN trainers t ON s.trainer_id=t.id
      LEFT JOIN users u ON t.user_id=u.id
      LEFT JOIN trainers tb ON b.trainer_id=tb.id
      LEFT JOIN users ub ON tb.user_id=ub.id
      WHERE 1=1`;
    const params = [];
    if (batch_id) { q += ' AND s.batch_id=?'; params.push(batch_id); }
    if (date) { q += ' AND s.date=?'; params.push(date); }
    if (trainer_id) { q += ' AND s.trainer_id=?'; params.push(trainer_id); }
    if (req.user.role === 'trainer') {
      const trainer = await db.prepare('SELECT id FROM trainers WHERE user_id=?').get(req.user.id);
      if (trainer) { q += ' AND s.trainer_id=?'; params.push(trainer.id); }
    }
    q += ' ORDER BY s.date ASC, s.session_number ASC LIMIT 500';
    const rows = await db.prepare(q).all(...params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /upcoming — all sessions in next 14 days across all batches
// POST /:id/qr — generate (or retrieve) a daily attendance code for this session
router.post('/:id/qr', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const sess = await db.prepare(`SELECT s.*, b.name as batch_name FROM sessions s
      LEFT JOIN batches b ON s.batch_id = b.id WHERE s.id = ?`).get(req.params.id);
    if (!sess) return res.status(404).json({ error: 'Session not found' });

    // Attendance QR is valid only ON the session's own date — no early codes for
    // future sessions and no re-opening past ones. Compare against today's date
    // in IST (UTC+5:30) so the cut-off matches the local calendar day regardless
    // of the server's timezone.
    const todayIST = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    if ((sess.date || '') !== todayIST) {
      const when = sess.date < todayIST ? 'a past session' : 'a future session';
      return res.status(400).json({
        error: 'QR codes can only be generated on the session date. This is ' + when
          + ' (dated ' + (sess.date || 'unknown') + '); today is ' + todayIST + '.'
      });
    }

    // Build a deterministic, human-readable code from session data
    const batchPart = (sess.batch_name || 'SES').replace(/[^A-Z0-9]/gi, '').substring(0, 6).toUpperCase();
    const datePart  = (sess.date || '').replace(/-/g, '').substring(2); // YYMMDD
    const code      = 'ATT-' + batchPart + '-' + datePart + '-' + String(sess.session_number || sess.id).padStart(2, '0');

    // Persist the code on the session so students can validate it
    try {
      await db.prepare('UPDATE sessions SET attendance_code = ? WHERE id = ?').run(code, sess.id);
    } catch(e) { /* column may not exist yet — non-fatal */ }

    res.json({ code, session_number: sess.session_number, date: sess.date, batch: sess.batch_name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/upcoming', async (req, res) => {
  try {
    const rows = await db.prepare(`
      SELECT s.*, b.name as batch_name, b.mode, b.room, b.meet_link as batch_meet,
        c.name as course_name, u.name as trainer_name,
        COUNT(DISTINCT st.id) as total_students
      FROM sessions s
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses c ON c.id=b.course_id
      LEFT JOIN users u ON s.trainer_id=u.id
      LEFT JOIN students st ON st.batch_id=b.id AND st.status='active'
      WHERE s.date >= to_char(CURRENT_DATE, 'YYYY-MM-DD') AND s.date <= to_char(CURRENT_DATE + INTERVAL '14 days', 'YYYY-MM-DD')
        AND s.status='scheduled'
      GROUP BY s.id, b.name, b.mode, b.room, b.meet_link, c.name, u.name
      ORDER BY s.date, s.start_time
    `).all();
    // Group by date
    const grouped = {};
    rows.forEach(r => {
      if (!grouped[r.date]) grouped[r.date] = [];
      grouped[r.date].push(r);
    });
    res.json({ schedule: grouped, total: rows.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/today', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const rows = await db.prepare(`SELECT s.*, b.name as batch_name, b.mode, b.room, b.meet_link as batch_meet,
      u.name as trainer_name,
      (SELECT COUNT(*) FROM (
         SELECT st.id FROM students st WHERE st.batch_id = b.id
         UNION
         SELECT e.student_id FROM enrollments e WHERE e.batch_id = b.id AND e.status = 'active'
       ) q) as student_count
      FROM sessions s
      LEFT JOIN batches b ON s.batch_id=b.id LEFT JOIN trainers t ON s.trainer_id=t.id
      LEFT JOIN users u ON t.user_id=u.id WHERE s.date=? ORDER BY s.start_time`).all(today);
    rows.forEach(r => { r.student_count = Number(r.student_count) || 0; });
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const s = await db.prepare(`SELECT s.*, b.name as batch_name FROM sessions s LEFT JOIN batches b ON s.batch_id=b.id WHERE s.id=?`).get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    const attendance = await db.prepare(`SELECT a.*, u.name as student_name FROM attendance a
      JOIN students st ON a.student_id=st.id JOIN users u ON st.user_id=u.id WHERE a.session_id=?`).all(s.id);
    res.json({ ...s, attendance });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const { batch_id, session_number, date, start_time, end_time, topic_covered, planned_topic, trainer_id, room, meet_link } = req.body;
    if (!batch_id || !date) return res.status(400).json({ error: 'batch_id and date are required' });
    // Auto-assign next session number if not provided
    const nextNum = session_number || (await db.prepare('SELECT COALESCE(MAX(session_number),0)+1 as n FROM sessions WHERE batch_id=?').get(batch_id)).n;
    const r = await db.prepare('INSERT INTO sessions (batch_id,session_number,date,start_time,end_time,topic_covered,planned_topic,trainer_id,room,meet_link,status) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(batch_id, nextNum, date, start_time||null, end_time||null, topic_covered||null, planned_topic||null, trainer_id||null, room||null, meet_link||null, 'scheduled');
    // Update batch: sync total_sessions count and extend end_date if this session is beyond it
    const totalCount = (await db.prepare('SELECT COUNT(*) as c FROM sessions WHERE batch_id=?').get(batch_id)).c;
    const maxDate = (await db.prepare('SELECT MAX(date) as d FROM sessions WHERE batch_id=?').get(batch_id)).d;
    const batch = await db.prepare('SELECT end_date FROM batches WHERE id=?').get(batch_id);
    const newEnd = (batch && batch.end_date && batch.end_date >= maxDate) ? batch.end_date : maxDate;
    await db.prepare('UPDATE batches SET total_sessions=?, end_date=? WHERE id=?').run(totalCount, newEnd, batch_id);
    res.status(201).json({ id: r.lastInsertRowid, session_number: nextNum, message: 'Session scheduled', batch_total_sessions: totalCount, batch_end_date: newEnd });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const sess = await db.prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id);
    if (!sess) return res.status(404).json({ error: 'Session not found' });
    if (sess.status === 'completed' && req.query.force !== 'true') {
      return res.status(400).json({ error: 'Cannot delete a completed session. Use force=true to override.' });
    }
    // Delete attendance records first
    await db.prepare('DELETE FROM attendance WHERE session_id=?').run(sess.id);
    await db.prepare('DELETE FROM sessions WHERE id=?').run(sess.id);
    // Re-number remaining sessions for this batch to keep sequence clean
    const remaining = await db.prepare('SELECT id FROM sessions WHERE batch_id=? ORDER BY date ASC, id ASC').all(sess.batch_id);
    let idx = 0;
    for (const s of remaining) {
      await db.prepare('UPDATE sessions SET session_number=? WHERE id=?').run(idx + 1, s.id);
      idx++;
    }
    // Sync total_sessions and end_date to actual session count/last date
    const lastDate = remaining.length > 0
      ? (await db.prepare('SELECT MAX(date) as d FROM sessions WHERE batch_id=?').get(sess.batch_id)).d
      : null;
    await db.prepare('UPDATE batches SET total_sessions=?, end_date=COALESCE(?,end_date) WHERE id=?').run(remaining.length, lastDate, sess.batch_id);
    res.json({ message: 'Session deleted', remaining: remaining.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const { status, topic_covered, trainer_notes, room, meet_link } = req.body;
    const existing = await db.prepare('SELECT id FROM sessions WHERE id=?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Session not found' });
    await db.prepare(`UPDATE sessions SET
      status=COALESCE(?,status),
      topic_covered=COALESCE(?,topic_covered),
      trainer_notes=COALESCE(?,trainer_notes),
      room=COALESCE(?,room),
      meet_link=COALESCE(?,meet_link)
      WHERE id=?`).run(status||null, topic_covered||null, trainer_notes||null, room||null, meet_link||null, req.params.id);
    // NOTE: total_sessions reflects ALL sessions (scheduled + completed), not just completed ones
    // Do NOT overwrite total_sessions when marking completed — that count is managed by session creation/deletion
    res.json({ message: 'Updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

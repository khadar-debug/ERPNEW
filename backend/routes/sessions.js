const express = require('express');
const jwt = require('jsonwebtoken');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const router = express.Router();
const SECRET = require('../lib/secret');
const { todayIST } = require('../lib/ist');
router.use(authenticate);

router.get('/', async (req, res) => {
  try {
    const { batch_id, date, trainer_id, module_id } = req.query;
    let q = `SELECT s.*, b.name as batch_name, sm.title as module_title,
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
      LEFT JOIN syllabus_modules sm ON s.module_id=sm.id
      WHERE 1=1`;
    const params = [];
    if (batch_id) { q += ' AND s.batch_id=?'; params.push(batch_id); }
    if (date) { q += ' AND s.date=?'; params.push(date); }
    // 'none' catches sessions predating per-module scheduling, which have no module_id.
    if (module_id === 'none') { q += ' AND s.module_id IS NULL'; }
    else if (module_id) { q += ' AND s.module_id=?'; params.push(module_id); }
    if (trainer_id === 'none') { q += ' AND s.trainer_id IS NULL'; }
    else if (trainer_id) { q += ' AND s.trainer_id=?'; params.push(trainer_id); }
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
    if (sess.status === 'suspended') return res.status(400).json({ error: 'This session was suspended (' + (sess.suspended_reason || 'no reason recorded') + ') — no attendance can be taken for it' });

    // Attendance QR is valid only ON the session's own date — no early codes for
    // future sessions and no re-opening past ones. The cut-off has to follow the
    // Indian calendar day whatever the server's timezone is; todayIST() does that
    // centrally (this used to hand-add 5.5 hours to a UTC timestamp here).
    const today = todayIST();
    if ((sess.date || '') !== today) {
      const when = sess.date < today ? 'a past session' : 'a future session';
      return res.status(400).json({
        error: 'QR codes can only be generated on the session date. This is ' + when
          + ' (dated ' + (sess.date || 'unknown') + '); today is ' + today + '.'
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
    const today = todayIST();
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

// ── SUSPEND & SHIFT ────────────────────────────────────────────────────────────
// A class day lost to an institute closure or a trainer's leave is never deleted:
// the session row is marked status='suspended' with the reason (the honest record
// that class did NOT happen), a replacement clone is created on the next class
// day, and every later session of the same TRACK cascades one class day forward,
// so the syllabus keeps its full number of sessions. Completed sessions are never
// touched — if attendance was marked, the class happened.
// A track is one independent day-sequence: for a parallel batch each module runs
// its own slot, so tracks are per-module (Phase 1 can pause while Phase 5 keeps
// moving); a sequential batch is a single track.
const DOW_MAP = { 1: [1], 2: [1, 4], 3: [1, 3, 5], 4: [1, 2, 4, 5], 5: [1, 2, 3, 4, 5] };

// Class-day calendar for one batch: which weekdays it runs plus its centre's holidays.
async function classCalendar(batch) {
  const targetDows = DOW_MAP[Math.min(batch.days_per_week || 5, 5)] || [1, 2, 3, 4, 5];
  let holidays = [];
  try {
    if (batch.center_id) {
      const centre = await db.prepare('SELECT state FROM centers WHERE id=?').get(batch.center_id);
      if (centre && centre.state) holidays = (await db.prepare('SELECT date FROM holidays WHERE state=?').all(centre.state)).map(r => r.date);
    }
    if (!holidays.length) holidays = (await db.prepare('SELECT date FROM holidays').all()).map(r => r.date);
  } catch (e) {}
  return { targetDows, holidaySet: new Set(holidays) };
}

// Next class day STRICTLY AFTER dateStr for this calendar (skips off-days + holidays).
function nextClassDay(dateStr, cal) {
  const d = new Date(dateStr);
  for (let i = 0; i < 400; i++) {
    d.setDate(d.getDate() + 1);
    const ds = d.toISOString().slice(0, 10);
    if (cal.targetDows.includes(d.getDay()) && !cal.holidaySet.has(ds)) return ds;
  }
  return dateStr; // unreachable in practice — guard against a broken calendar
}

// Suspend the given SCHEDULED sessions of ONE batch and cascade their tracks.
// Returns { suspended, moved } counts. Caller has already verified status.
// blockedDates (optional Set of YYYY-MM-DD): extra closed days for THIS operation —
// when a whole range is suspended, no replacement or cascaded session may land on
// any day of that range, so they are treated exactly like holidays.
async function suspendAndShift(batch, toSuspend, reason, blockedDates, cancelType) {
  const cal = await classCalendar(batch);
  if (blockedDates && blockedDates.size) for (const d of blockedDates) cal.holidaySet.add(d);
  const parallel = batch.schedule_mode === 'parallel';
  let suspended = 0, moved = 0;
  // Earliest first: each suspension is one full one-day cascade of its own track,
  // so several suspended days in one track simply cascade repeatedly.
  const list = toSuspend.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)) || (a.id - b.id));
  for (const sus of list) {
    // Future scheduled sessions of the SAME track (excluding the one being suspended)
    const q = `SELECT id, date FROM sessions WHERE batch_id=? AND status='scheduled' AND date>=? AND id<>?`
      + (parallel ? ' AND COALESCE(module_id,0)=?' : '') + ' ORDER BY date, id';
    const args = [batch.id, sus.date, sus.id];
    if (parallel) args.push(Number(sus.module_id) || 0);
    const future = await db.prepare(q).all(...args);

    await db.prepare(`UPDATE sessions SET status='suspended', suspended_reason=?, cancel_type=? WHERE id=? AND status='scheduled'`).run(reason, cancelType || null, sus.id);
    suspended++;

    // Replacement clone on the next class day; keeps topic/slot/trainer/module.
    const repl = nextClassDay(sus.date, cal);
    await db.prepare(`INSERT INTO sessions (batch_id, session_number, date, status, trainer_id, module_id, batch_module_id, planned_topic, start_time, end_time, room, meet_link)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      batch.id, sus.session_number, repl, 'scheduled', sus.trainer_id || null, sus.module_id || null, sus.batch_module_id || null,
      sus.planned_topic || null, sus.start_time || null, sus.end_time || null, sus.room || null, sus.meet_link || null);
    moved++;

    // Cascade: each later session that now collides moves to the following class
    // day; the first gap in the track absorbs the shift and the cascade stops.
    let prev = repl;
    for (const r of future) {
      if (String(r.date) > prev) break;
      const nd = nextClassDay(prev, cal);
      await db.prepare('UPDATE sessions SET date=? WHERE id=?').run(nd, r.id);
      prev = nd; moved++;
    }
  }
  // Re-number live sessions by date (suspended rows keep their old number as part
  // of the record) and sync the batch's total/end-date to the live schedule.
  const live = await db.prepare(`SELECT id FROM sessions WHERE batch_id=? AND status<>'suspended' ORDER BY date, start_time, id`).all(batch.id);
  let n = 0;
  for (const s of live) await db.prepare('UPDATE sessions SET session_number=? WHERE id=?').run(++n, s.id);
  const maxDate = (await db.prepare(`SELECT MAX(date) d FROM sessions WHERE batch_id=? AND status<>'suspended'`).get(batch.id)).d;
  const newEnd = (batch.end_date && maxDate && batch.end_date >= maxDate) ? batch.end_date : (maxDate || batch.end_date);
  await db.prepare('UPDATE batches SET total_sessions=?, end_date=? WHERE id=?').run(live.length, newEnd, batch.id);
  return { suspended, moved };
}

// POST /sessions/suspend-day — unplanned closure. ADMIN ONLY: this shifts the
// calendar of every affected batch. Optional batch_ids narrows it to selected
// batches; omitted/empty means the whole institute (every batch with class that day).
// Optional end_date turns the single day into an inclusive range (multi-day closure):
// every day in the range is treated as closed, so shifted sessions land AFTER it.
router.post('/suspend-day', requireRole('admin'), async (req, res) => {
  try {
    const { date, end_date, reason, batch_ids } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    const endD = (end_date && /^\d{4}-\d{2}-\d{2}$/.test(end_date)) ? end_date : date;
    if (endD < date) return res.status(400).json({ error: 'The end date cannot be before the start date' });
    if (!reason || !String(reason).trim()) return res.status(400).json({ error: 'A reason is required — it is shown on every suspended session' });
    // Every calendar day of the range is closed for this operation (holiday-like),
    // so replacements and cascades can never land inside it. Cap: 31 days.
    const blocked = new Set();
    { const d = new Date(date); let guard = 0;
      while (guard++ < 31) { const ds = d.toISOString().slice(0, 10); if (ds > endD) break; blocked.add(ds); d.setDate(d.getDate() + 1); } }
    if (blocked.size >= 31) return res.status(400).json({ error: 'Range too long — suspend at most 31 days at a time' });
    const ids = Array.isArray(batch_ids) ? batch_ids.map(Number).filter(n => n > 0) : [];
    let q = `SELECT * FROM sessions WHERE date>=? AND date<=? AND status='scheduled'`;
    const args = [date, endD];
    if (ids.length) { q += ` AND batch_id IN (${ids.map(() => '?').join(',')})`; args.push(...ids); }
    const sessions = await db.prepare(q).all(...args);
    const rangeLabel = endD === date ? date : date + ' to ' + endD;
    if (!sessions.length) return res.status(400).json({ error: 'No scheduled sessions on ' + rangeLabel + (ids.length ? ' in the selected batch(es)' : '') + ' — nothing to suspend (completed sessions are left untouched)' });
    const byBatch = {};
    for (const s of sessions) (byBatch[s.batch_id] = byBatch[s.batch_id] || []).push(s);
    let suspended = 0, moved = 0; const batchNames = [];
    for (const bid of Object.keys(byBatch)) {
      const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(bid);
      if (!batch) continue;
      const r = await suspendAndShift(batch, byBatch[bid], String(reason).trim(), blocked);
      suspended += r.suspended; moved += r.moved; batchNames.push(batch.name);
    }
    res.json({ success: true, date, end_date: endD, suspended, moved, batches: batchNames,
      message: suspended + ' session(s) suspended (' + rangeLabel + ') across ' + batchNames.length + ' batch(es); schedules shifted past the closure' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /sessions/trainer-leave?trainer_id&start&end[&batch_ids=1,2] — the sessions a
// trainer's leave affects, for the coordinator to resolve one by one (substitute or
// postpone). Optional batch_ids narrows it to selected batches; omitted means all.
router.get('/trainer-leave', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { trainer_id, start, end, batch_ids } = req.query;
    if (!trainer_id) return res.status(400).json({ error: 'trainer_id is required' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '')) return res.status(400).json({ error: 'start and end dates (YYYY-MM-DD) are required' });
    const ids = String(batch_ids || '').split(',').map(Number).filter(n => n > 0);
    let q = `SELECT s.id, s.date, s.start_time, s.end_time, s.session_number, s.planned_topic, s.status,
        b.name AS batch_name, m.title AS module_title
      FROM sessions s
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN syllabus_modules m ON s.module_id=m.id
      WHERE s.trainer_id=? AND s.date>=? AND s.date<=? AND s.status='scheduled'`;
    const args = [trainer_id, start, end];
    if (ids.length) { q += ` AND s.batch_id IN (${ids.map(() => '?').join(',')})`; args.push(...ids); }
    q += ' ORDER BY s.date, s.start_time, s.id';
    const rows = await db.prepare(q).all(...args);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /sessions/reassign — substitute trainer for specific sessions (the class
// still happens). Coordinator/admin only: trainers must not reassign classes.
router.post('/reassign', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const { session_ids, trainer_id } = req.body;
    if (!Array.isArray(session_ids) || !session_ids.length) return res.status(400).json({ error: 'session_ids is required' });
    if (!trainer_id) return res.status(400).json({ error: 'A substitute trainer_id is required' });
    const t = await db.prepare('SELECT t.id, u.name FROM trainers t LEFT JOIN users u ON t.user_id=u.id WHERE t.id=?').get(trainer_id);
    if (!t) return res.status(404).json({ error: 'Substitute trainer not found' });
    let updated = 0;
    for (const id of session_ids) {
      const r = await db.prepare(`UPDATE sessions SET trainer_id=? WHERE id=? AND status='scheduled'`).run(trainer_id, Number(id));
      updated += (r && r.changes) ? r.changes : 0;
    }
    // Batch names + date range go into the response so the audit log can say
    // WHICH classes were covered, not just how many.
    const marks = session_ids.map(() => '?').join(',');
    const info = await db.prepare(`SELECT b.name, MIN(s.date) AS d1, MAX(s.date) AS d2 FROM sessions s LEFT JOIN batches b ON s.batch_id=b.id WHERE s.id IN (${marks}) GROUP BY b.name`).all(...session_ids.map(Number));
    const batches = info.map(r => r.name).filter(Boolean);
    const dates = info.length ? [info.reduce((m, r) => m < r.d1 ? m : r.d1, info[0].d1), info.reduce((m, r) => m > r.d2 ? m : r.d2, info[0].d2)] : [];
    res.json({ success: true, updated, trainer_name: t.name || ('trainer #' + trainer_id), batches, dates,
      message: updated + ' session(s) reassigned to ' + (t.name || 'substitute') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /sessions/postpone — suspend specific sessions (e.g. a trainer's classes
// while on leave, no substitute available) and cascade ONLY their own tracks.
// ADMIN ONLY: the coordinator's job is to find a substitute; shifting the schedule
// is the admin's call, taken only when no substitute exists.
router.post('/postpone', requireRole('admin'), async (req, res) => {
  try {
    const { session_ids, reason } = req.body;
    if (!Array.isArray(session_ids) || !session_ids.length) return res.status(400).json({ error: 'session_ids is required' });
    if (!reason || !String(reason).trim()) return res.status(400).json({ error: 'A reason is required — it is shown on every suspended session' });
    const marks = session_ids.map(() => '?').join(',');
    const sessions = await db.prepare(`SELECT * FROM sessions WHERE id IN (${marks}) AND status='scheduled'`).all(...session_ids.map(Number));
    if (!sessions.length) return res.status(400).json({ error: 'None of the selected sessions are still scheduled' });
    const byBatch = {};
    for (const s of sessions) (byBatch[s.batch_id] = byBatch[s.batch_id] || []).push(s);
    let suspended = 0, moved = 0; const batchNames = [];
    for (const bid of Object.keys(byBatch)) {
      const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(bid);
      if (!batch) continue;
      const r = await suspendAndShift(batch, byBatch[bid], String(reason).trim());
      suspended += r.suspended; moved += r.moved; batchNames.push(batch.name);
    }
    // Batch names + date range in the response so the audit entry names WHICH
    // classes were postponed, not just how many.
    const dts = sessions.map(s => s.date).sort();
    res.json({ success: true, suspended, moved, batches: batchNames, dates: [dts[0], dts[dts.length - 1]],
      message: suspended + ' session(s) postponed; their schedule tracks shifted forward' });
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
// The shift-forward engine is reused by the per-module cancel-date API in batches.js.
module.exports.suspendAndShift = suspendAndShift;

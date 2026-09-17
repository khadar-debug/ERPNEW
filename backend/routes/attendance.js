const express = require('express');
const jwt = require('jsonwebtoken');
const { db } = require('../database');
const { authenticate } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');
const { trainerScope, inClause } = require('../middleware/trainer-scope');
// The By Student table used to be fed by GET /students, which center-scopes its rows.
// Imported so moving it onto /by-student keeps that restriction rather than quietly
// showing centre-limited staff every centre.
const { centerScopeIds } = require('../middleware/center-scope');
const notify = require('../notifications');
const { getAttendanceStats, getAttendanceBreakdown } = require('../lib/attendance-stats');
const router = express.Router();
const SECRET = require('../lib/secret');
const { todayIST, addDaysIST } = require('../lib/ist');
router.use(authenticate);

router.get('/', async (req, res) => {
  try {
    const { batch_id, student_id, session_id } = req.query;
    let q = `SELECT a.*, u.name as student_name, s.date,
      COALESCE(s.topic_covered, s.planned_topic) as topic_covered, s.session_number
      FROM attendance a JOIN students st ON a.student_id=st.id JOIN users u ON st.user_id=u.id
      JOIN sessions s ON a.session_id=s.id WHERE 1=1`;
    const params = [];
    if (batch_id) { q += ' AND a.batch_id=?'; params.push(batch_id); }
    if (student_id) { q += ' AND a.student_id=?'; params.push(student_id); }
    if (session_id) { q += ' AND a.session_id=?'; params.push(session_id); }
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      q += ' AND a.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    q += ' ORDER BY s.date DESC LIMIT 200';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/bulk', requirePerm('edit_attendance'), async (req, res) => {
  try {
    const { session_id, records } = req.body;
    const session = await db.prepare('SELECT * FROM sessions WHERE id=?').get(session_id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    // Re-submitting attendance for a session must UPDATE, not append. There is no
    // UNIQUE constraint on attendance(session_id,student_id), so a plain INSERT would
    // create duplicate rows and inflate every count. We therefore clear this session's
    // existing attendance inside the transaction and re-insert the submitted set,
    // making submit idempotent (the trainer's submission is authoritative).
    const insert = db.prepare('INSERT INTO attendance (session_id,student_id,batch_id,status,mode,marked_by) VALUES (?,?,?,?,?,?)');
    await db.exec('BEGIN');
    try {
      await db.prepare('DELETE FROM attendance WHERE session_id=?').run(session_id);
      for (const r of records) await insert.run(session_id, r.student_id, session.batch_id, r.status, r.mode || 'trainer', req.user.id);
      await db.exec('COMMIT');
    } catch (txErr) { await db.exec('ROLLBACK'); throw txErr; }
    await db.prepare('UPDATE sessions SET status=? WHERE id=?').run('completed', session_id);
    const presentCount = records.filter(r => r.status === 'present').length;
    const batch = await db.prepare('SELECT name as batch_name FROM batches WHERE id=?').get(session.batch_id);
    const today = new Date().toLocaleDateString('en-IN');
    for (const r of records) {
      const stu = await db.prepare('SELECT s.*, u.name, u.email FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?').get(r.student_id);
      if (!stu) continue;
      const emailArgs = { studentName: stu.name, studentEmail: stu.email || '', batchName: batch ? batch.batch_name : '', sessionNumber: session.session_number, date: session.date };
      if (r.status === 'present') {
        notify.notifySessionPresent(emailArgs).catch(() => {});
      } else if (r.status === 'absent') {
        notify.notifySessionAbsent(emailArgs).catch(() => {});
        if (stu.parent_phone) notify.notifyAbsent({ studentName: stu.name, parentPhone: stu.parent_phone, batchName: batch ? batch.batch_name : '', date: today }).catch(() => {});
        const stats = await getAttendanceStats(r.student_id, session.batch_id);
        if (stats.present_pct < 75 && stu.parent_phone) notify.notifyLowAttendance({ studentName: stu.name, parentPhone: stu.parent_phone, studentEmail: stu.email || '', attendancePct: stats.present_pct, batchName: batch ? batch.batch_name : '' }).catch(() => {});
      }
    }
    res.json({ message: 'Attendance marked', present: presentCount, total: records.length, whatsapp_sent: records.filter(r => r.status === 'absent').length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/qr-verify', async (req, res) => {
  try {
    const { token, student_id } = req.body;
    let payload;
    try { payload = jwt.verify(token, SECRET); } catch (e) { return res.status(400).json({ error: 'QR code expired or invalid' }); }
    if (payload.type !== 'attendance') return res.status(400).json({ error: 'Invalid QR type' });
    const existing = await db.prepare('SELECT id FROM attendance WHERE session_id=? AND student_id=?').get(payload.session_id, student_id);
    if (existing) return res.json({ message: 'Already marked present', already: true });
    const session = await db.prepare('SELECT * FROM sessions WHERE id=?').get(payload.session_id);
    // marked_by references users(id) — resolve the student's user account
    const stuRow = await db.prepare('SELECT s.user_id, u.name, u.email FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?').get(student_id);
    await db.prepare('INSERT INTO attendance (session_id,student_id,batch_id,status,mode,marked_by) VALUES (?,?,?,?,?,?)').run(payload.session_id, student_id, session.batch_id, 'present', 'qr', (stuRow && stuRow.user_id) || (req.user && req.user.id) || null);
    if (stuRow) {
      const batch = await db.prepare('SELECT name as batch_name FROM batches WHERE id=?').get(session.batch_id);
      notify.notifySessionPresent({ studentName: stuRow.name, studentEmail: stuRow.email || '', batchName: batch ? batch.batch_name : '', sessionNumber: session.session_number, date: session.date }).catch(() => {});
    }
    res.json({ message: 'Attendance marked via QR', session_id: payload.session_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /attendance/my — student's own attendance history + today's session(s)
router.get('/my', async (req, res) => {
  try {
    const student = await db.prepare(`SELECT s.*, b.name as batch_name, b.time_slot, b.room, b.mode
      FROM students s LEFT JOIN batches b ON s.batch_id = b.id
      WHERE s.user_id = ?`).get(req.user.id);
    if (!student) return res.json({ student: null, records: [], today_session: null, today_sessions: [] });
    const today = todayIST();
    // A batch can run more than one session in a day (e.g. two time slots) — return all of
    // them so the student can see what's scheduled, not just whichever comes first.
    // Every batch the student is enrolled in is covered, not only the one named by
    // students.batch_id: that column records the first batch they ever joined, so a
    // second batch's class was missing from their own timetable entirely and they had
    // no way to know a session was on, let alone check in to it.
    // Deliberately excludes s.attendance_code: that code is the proof-of-presence secret the
    // trainer displays as a QR/on-screen code — the student must scan/read it, never receive
    // it in advance from their own session data (that would let anyone check in from anywhere).
    const todaySessions = await db.prepare(`SELECT s.id, s.batch_id, s.session_number, s.date, s.start_time,
        s.end_time, s.topic_covered, s.trainer_id, s.room, s.meet_link, s.recording_url, s.status,
        s.planned_topic, s.trainer_notes, s.module_id, b.name as batch_name, b.time_slot, b.room, b.mode
      FROM sessions s LEFT JOIN batches b ON s.batch_id = b.id
      WHERE s.date = ?
        AND (s.batch_id = ? OR EXISTS (SELECT 1 FROM enrollments e
             WHERE e.student_id = ? AND e.batch_id = s.batch_id AND e.status = 'active'))
      ORDER BY s.start_time`).all(today, student.batch_id, student.id);
    const records = await db.prepare(`SELECT a.*, s.date, s.session_number,
        COALESCE(s.topic_covered, s.planned_topic) as topic, b.name as batch_name
      FROM attendance a
      JOIN sessions s ON a.session_id = s.id
      LEFT JOIN batches b ON s.batch_id = b.id
      WHERE a.student_id = ?
      ORDER BY s.date DESC LIMIT 20`).all(student.id);
    const stats = await getAttendanceStats(student.id, student.batch_id);
    res.json({ student, records, stats, today_session: todaySessions[0] || null, today_sessions: todaySessions });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /attendance/breakdown — session-by-session present/absent detail behind the
// present%/absent% figures. Students only ever see their own; staff can pass student_id
// (and batch_id, for a student who has moved batches) to inspect anyone.
router.get('/breakdown', async (req, res) => {
  try {
    let studentId = req.query.student_id ? Number(req.query.student_id) : null;
    let batchId = req.query.batch_id ? Number(req.query.batch_id) : null;
    if (req.user.role === 'student') {
      const student = await db.prepare('SELECT * FROM students WHERE user_id = ?').get(req.user.id);
      if (!student) return res.status(403).json({ error: 'No student record is linked to your account.' });
      studentId = student.id;
      batchId = batchId || student.batch_id;
    }
    if (!studentId || !batchId) return res.status(400).json({ error: 'student_id and batch_id are required' });
    const stats = await getAttendanceStats(studentId, batchId);
    const breakdown = await getAttendanceBreakdown(studentId, batchId);
    res.json({ stats, breakdown });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /attendance/code-checkin — student self check-in via QR code or manual code
router.post('/code-checkin', async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: 'Attendance code is required' });
    const session = await db.prepare(`SELECT s.*, b.name as batch_name
      FROM sessions s LEFT JOIN batches b ON s.batch_id = b.id
      WHERE UPPER(s.attendance_code) = UPPER(?)`).get(code.trim());
    if (!session) return res.status(404).json({ error: 'Invalid code. Please check and try again.' });
    const today = todayIST();
    if (session.date !== today) return res.status(400).json({ error: 'This code is for ' + session.date + ', not today.' });
    // A user can have more than one students row (multiple enrollments, or legacy
    // duplicate/orphan rows with a null batch_id). Match the row for THIS session's
    // batch directly instead of grabbing an arbitrary row and comparing — otherwise
    // a null-batch duplicate is picked and check-in wrongly fails.
    const anyStudent = await db.prepare('SELECT id FROM students WHERE user_id = ?').get(req.user.id);
    if (!anyStudent) return res.status(403).json({ error: 'No student record is linked to your account.' });
    // batch_id alone answers "is this their FIRST batch", not "are they in this batch".
    // The column is set once at admission and never rewritten, so a student added to a
    // second batch was refused at the door of every session in it — told the session was
    // not theirs while sitting in the room. enrollments is checked as well, which is
    // where a second batch is actually recorded.
    const student = await db.prepare(
      `SELECT * FROM students WHERE user_id = ?
         AND (batch_id = ? OR EXISTS (SELECT 1 FROM enrollments e
              WHERE e.student_id = students.id AND e.batch_id = ? AND e.status = 'active'))`
    ).get(req.user.id, session.batch_id, session.batch_id);
    if (!student) return res.status(403).json({ error: 'This session does not belong to your batch.' });
    const existing = await db.prepare('SELECT id FROM attendance WHERE session_id = ? AND student_id = ?').get(session.id, student.id);
    if (existing) return res.json({ message: 'Already marked present', already: true, session_number: session.session_number, batch: session.batch_name, date: session.date });
    // marked_by references users(id) — use the logged-in user's id, not the students-table id
    await db.prepare('INSERT INTO attendance (session_id, student_id, batch_id, status, mode, marked_by) VALUES (?,?,?,?,?,?)').run(session.id, student.id, session.batch_id, 'present', 'qr', req.user.id);
    notify.notifySessionPresent({ studentName: req.user.name, studentEmail: req.user.email, batchName: session.batch_name, sessionNumber: session.session_number, date: session.date }).catch(() => {});
    res.json({ message: 'Attendance marked successfully', session_number: session.session_number, batch: session.batch_name, date: session.date });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /attendance/by-student — the "By Student" table: one row per student PER BATCH.
//
// The table lists a student with a batch and that batch's figures, so it has to be
// keyed on membership, not on the student. It used to be built from GET /students,
// one row each, labelled with students.batch_id — the first batch a student ever
// joined. A student in two batches therefore appeared once, under the wrong batch, and
// the batch dropdown filters on that label, so selecting PIAA-2026-008 hid them: the
// trainer saw 4 of 7 and the three with an older primary batch were filed under it.
//
// The figures were wrong in the same way even when the row was visible — sessions and
// attendance % came from the first batch while the row claimed to describe another.
//
// Kept separate from GET /students deliberately. That endpoint returns one row per
// student and the Students page counts on it; emitting duplicates there to satisfy this
// table would break every other reader.
router.get('/by-student', async (req, res) => {
  try {
    let q = `SELECT s.id AS student_id, u.name, s.student_code, b.id AS batch_id,
                    b.name AS batch_name
               FROM students s
               JOIN users u ON u.id = s.user_id
               JOIN batches b ON (b.id = s.batch_id
                    OR EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id = s.id
                               AND e.batch_id = b.id AND e.status = 'active'))
              WHERE s.status = 'active'`;
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      // Scoped on the batch the row is about, so a trainer sees a student's figures for
      // the batches they teach and not for any other batch that student is in.
      q += ' AND b.id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) q += ' AND s.center_id IN (' + inClause(centerIds) + ')';
    q += ' ORDER BY b.name, u.name';
    const rows = await db.prepare(q).all();
    const out = [];
    for (const r of rows) {
      const total = Number((await db.prepare('SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=?').get(r.batch_id)).cnt);
      const st = await getAttendanceStats(r.student_id, r.batch_id);
      out.push({
        student_id: r.student_id, name: r.name, student_code: r.student_code,
        batch_id: r.batch_id, batch_name: r.batch_name,
        sessions_total: total, sessions_done: st.sessions_occurred,
        sessions_present: st.sessions_present, sessions_absent: st.sessions_absent,
        attendance_pct: st.present_pct,
      });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/stats', async (req, res) => {
  try {
    let batchQ = "SELECT * FROM batches WHERE status='active'";
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      batchQ += ' AND id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    const batches = await db.prepare(batchQ).all();
    const stats = [];
    for (const b of batches) {
      const totalSess = Number((await db.prepare('SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=?').get(b.id)).cnt);
      // Attendance % is measured against sessions actually conducted, not future ones
      const doneSess = Number((await db.prepare("SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=? AND status='completed'").get(b.id)).cnt);
      // Everyone enrolled here, not just those whose stored batch_id names this batch.
      // The denominator is student_count x sessions_held, so omitting a student dropped
      // both their absences and their share of the total and the batch percentage came
      // out flattering — the figure looked healthy precisely because the students who
      // could not be marked were the ones left out of the sum.
      const students = await db.prepare(
        `SELECT id FROM students WHERE batch_id=?
           OR EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id=students.id
                      AND e.batch_id=? AND e.status='active')`).all(b.id, b.id);
      let totalPresent = 0, totalPossible = 0;
      for (const s of students) {
        totalPresent += Number((await db.prepare("SELECT COUNT(*) as cnt FROM attendance WHERE student_id=? AND batch_id=? AND status='present'").get(s.id, b.id)).cnt);
        totalPossible += doneSess;
      }
      const pct = totalPossible > 0 ? Math.min(100, Math.round((totalPresent / totalPossible) * 100)) : 0;
      stats.push({ batch_id: b.id, batch_name: b.name, total_sessions: totalSess, sessions_done: doneSess, student_count: students.length, attendance_pct: pct });
    }
    res.json(stats);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/at-risk', async (req, res) => {
  try {
    // One row per student PER BATCH they are in, rather than per student.
    //
    // Attendance is recorded against a batch, so "at risk" is only meaningful about a
    // batch: a student can sit comfortably above the threshold in one and never have
    // been marked at all in another. Keying this off students.batch_id judged everyone
    // solely on the first batch they ever joined, so a second batch's absences could not
    // raise a flag no matter how many piled up — the case the whole list exists to catch.
    let stuQ = `SELECT s.*, u.name, b.id AS risk_batch_id, b.name as batch_name
      FROM students s JOIN users u ON s.user_id=u.id
      JOIN batches b ON (b.id = s.batch_id
           OR EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id=s.id
                      AND e.batch_id=b.id AND e.status='active'))
      WHERE s.status='active'`;
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      // Filter on the batch being judged, not the student's stored one, or a trainer
      // would be shown a risk belonging to a batch they do not teach.
      stuQ += ' AND b.id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    const students = await db.prepare(stuQ).all();
    const atRisk = [];
    for (const s of students) {
      const total = Number((await db.prepare("SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=? AND status='completed'").get(s.risk_batch_id)).cnt);
      if (total === 0) continue;
      const present = Number((await db.prepare("SELECT COUNT(*) as cnt FROM attendance WHERE student_id=? AND batch_id=? AND status='present'").get(s.id, s.risk_batch_id)).cnt);
      const pct = Math.min(100, Math.round((present / total) * 100));
      if (pct < 75) atRisk.push({ ...s, attendance_pct: pct, risk_level: pct < 60 ? 'high' : 'medium' });
    }
    res.json(atRisk.sort((a, b) => a.attendance_pct - b.attendance_pct));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /attendance/kpis
router.get('/kpis', async (req, res) => {
  try {
    // "This week" runs Monday to today on the Indian calendar. Deriving the weekday
    // from the IST date string (rather than from the server's local clock) keeps the
    // week boundary right for the 00:00–05:30 IST window, when a UTC-based clock is
    // still on the previous day — and on a Monday that shifted the whole window back
    // by a week.
    const todayStr = todayIST();
    const dayOfWeek = new Date(todayStr + 'T00:00:00Z').getUTCDay();
    const weekStartStr = addDaysIST(todayStr, -(dayOfWeek === 0 ? 6 : dayOfWeek - 1));
    const monthStr = todayStr.slice(0, 7);
    // Trainers only see numbers for their own batches
    let batchFilter = '';
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      batchFilter = ' AND st.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
    }
    // Absences this week with no covering approved leave (leaves uses applicant_id)
    const unplanned = (await db.prepare(
      "SELECT COUNT(*) as cnt FROM attendance a JOIN sessions s ON a.session_id=s.id JOIN students st ON a.student_id=st.id WHERE a.status='absent' AND s.date>=? AND s.date<=? AND NOT EXISTS (SELECT 1 FROM leaves l WHERE l.applicant_id=st.user_id AND l.status='approved' AND l.start_date<=s.date AND l.end_date>=s.date)" + batchFilter
    ).get(weekStartStr, todayStr)).cnt;
    // Approved leaves this month — use updated_at as approval timestamp
    const approvedLeaves = (await db.prepare(
      "SELECT COUNT(*) as cnt FROM leaves l WHERE l.status='approved' AND to_char(l.updated_at::date,'YYYY-MM')=?"
      + (batchFilter ? " AND EXISTS (SELECT 1 FROM students st WHERE st.user_id=l.applicant_id" + batchFilter + ")" : '')
    ).get(monthStr)).cnt;
    res.json({ unplanned_this_week: unplanned, approved_leaves_this_month: approvedLeaves });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');
const notify = require('../notifications');
const { getAttendanceStats } = require('../lib/attendance-stats');
const { todayIST } = require('../lib/ist');
const router = express.Router();
router.use(authenticate);

async function nextCertNumber() {
  const year = new Date().getFullYear();
  const last = await db.prepare("SELECT cert_number FROM certificates WHERE cert_number LIKE ? ORDER BY cert_number DESC LIMIT 1").get(`CERT-${year}-%`);
  const seq = last ? parseInt(last.cert_number.split('-')[2]) + 1 : 1;
  return `CERT-${year}-${String(seq).padStart(3,'0')}`;
}

// GET /next-number — preview the next certificate number
router.get('/next-number', async (req, res) => {
  try { res.json({ cert_number: await nextCertNumber() }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/', async (req, res) => {
  try {
    let q = `SELECT c.*, u.name as student_name, s.student_code, co.name as course_name
      FROM certificates c JOIN students s ON c.student_id=s.id JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON c.batch_id=b.id LEFT JOIN courses co ON b.course_id=co.id`;
    const params = [];
    if (req.user.role === 'student') { q += ' WHERE s.user_id=?'; params.push(req.user.id); }
    q += ' ORDER BY c.issued_date DESC';
    const rows = await db.prepare(q).all(...params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /dashboard — ALL students with their cert status, one row PER BATCH ENROLLMENT
// (a student who has moved batches shows once for each batch they were ever enrolled in)
router.get('/dashboard', async (req, res) => {
  try {
    let q = `SELECT en.id as enrollment_id, en.student_id, en.batch_id, en.status as enrollment_status,
      s.total_fee, u.name, u.email, b.name as batch_name,
      b.total_sessions, b.mode, co.name as course_name, co.duration_months
      FROM enrollments en
      JOIN students s ON en.student_id=s.id JOIN users u ON s.user_id=u.id
      JOIN batches b ON en.batch_id=b.id JOIN courses co ON b.course_id=co.id
      WHERE s.status='active'`;
    const params = [];
    // Students only ever see their own rows
    if (req.user.role === 'student') { q += ' AND s.user_id=?'; params.push(req.user.id); }
    q += ' ORDER BY u.name, en.enrolled_date';
    const enrollments = await db.prepare(q).all(...params);

    const result = [];
    for (const en of enrollments) {
      const cert = await db.prepare("SELECT * FROM certificates WHERE student_id=? AND batch_id=? ORDER BY id DESC LIMIT 1").get(en.student_id, en.batch_id);
      // Completion tracks syllabus progress (sessions the trainer has flagged 'completed'),
      // separate from attendance — a student can attend everything held so far and still be
      // mid-course.
      const completedSess = Number((await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(en.batch_id)).c);
      const totalSess = en.total_sessions || 1;
      const feesDue = Number((await db.prepare("SELECT COUNT(*) as c FROM installments WHERE student_id=? AND status IN ('pending','overdue')").get(en.student_id)).c);
      const attStats = await getAttendanceStats(en.student_id, en.batch_id);
      const attPct = attStats.present_pct;
      const completion = Math.min(100, totalSess > 0 ? Math.round((completedSess / totalSess) * 100) : 0);
      // The certificate is for finishing the COURSE, so eligibility follows the explicit
      // module completions (batch window → "mark complete"), not the session ratio: a
      // reschedule can shrink total_sessions and push the ratio to 100% mid-course.
      // Flat batches (no modules) have nothing to mark, so they keep the session ratio.
      const mods = await db.prepare(
        "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status='completed') AS done FROM batch_modules WHERE batch_id=?"
      ).get(en.batch_id);
      const courseComplete = Number(mods.total) > 0
        ? Number(mods.done) === Number(mods.total)
        : completion >= 100;

      let certStatus = 'not_eligible';
      if (cert && cert.status === 'issued') certStatus = 'issued';
      else if (courseComplete && attPct >= 75 && feesDue === 0) certStatus = 'eligible';
      else if (!courseComplete) certStatus = 'pending_completion';
      else if (attPct < 75) certStatus = 'pending_attendance';
      else if (feesDue > 0) certStatus = 'pending_fees';

      // Grade from avg assessment score, scoped to this batch's assessments only
      const avgScore = (await db.prepare(`SELECT AVG(sub.score * 100.0 / a.total_marks) as avg
        FROM submissions sub JOIN assessments a ON sub.assessment_id=a.id
        WHERE sub.student_id=? AND a.batch_id=? AND sub.score IS NOT NULL`).get(en.student_id, en.batch_id)).avg || (attPct >= 90 ? 85 : attPct >= 80 ? 75 : 65);
      const grade = avgScore >= 90 ? 'A+' : avgScore >= 80 ? 'A' : avgScore >= 70 ? 'B+' : 'B';

      result.push({
        id: en.student_id, enrollment_id: en.enrollment_id, batch_id: en.batch_id,
        name: en.name, email: en.email,
        course_name: en.course_name, batch_name: en.batch_name,
        duration_months: en.duration_months,
        completion_pct: completion, attendance_pct: attPct, absent_pct: attStats.absent_pct,
        sessions_occurred: attStats.sessions_occurred, sessions_present: attStats.sessions_present, sessions_absent: attStats.sessions_absent,
        fees_cleared: feesDue === 0, fees_due: feesDue,
        grade, cert_status: certStatus,
        cert_number: cert ? cert.cert_number : null,
        cert_grade: cert ? cert.grade : null,
        issued_date: cert ? cert.issued_date : null,
      });
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/eligible', async (req, res) => {
  try {
    const enrollments = await db.prepare(`SELECT en.id as enrollment_id, en.student_id, en.batch_id,
      s.total_fee, u.name, u.email, b.name as batch_name, b.total_sessions,
      co.name as course_name FROM enrollments en
      JOIN students s ON en.student_id=s.id JOIN users u ON s.user_id=u.id
      JOIN batches b ON en.batch_id=b.id JOIN courses co ON b.course_id=co.id
      WHERE s.status='active'`).all();
    const withPct = [];
    for (const en of enrollments) {
      const already = await db.prepare('SELECT id FROM certificates WHERE student_id=? AND batch_id=? AND status=?').get(en.student_id, en.batch_id, 'issued');
      if (already) continue;
      const completedSess = Number((await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(en.batch_id)).c);
      if (completedSess === 0) continue;
      // Attendance % against sessions actually held so far (future sessions shouldn't penalise students)
      const attStats = await getAttendanceStats(en.student_id, en.batch_id);
      const attPct = attStats.present_pct;
      const feesDue = Number((await db.prepare("SELECT COUNT(*) as c FROM installments WHERE student_id=? AND status IN ('pending','overdue')").get(en.student_id)).c);
      const completion = en.total_sessions > 0 ? Math.round((completedSess / en.total_sessions) * 100) : 0;
      // Same course-completion rule as /dashboard: all modules explicitly completed, or —
      // for flat batches with no modules — every planned session taught.
      const mods = await db.prepare(
        "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status='completed') AS done FROM batch_modules WHERE batch_id=?"
      ).get(en.batch_id);
      const courseComplete = Number(mods.total) > 0
        ? Number(mods.done) === Number(mods.total)
        : completion >= 100;
      if (attPct >= 75 && feesDue === 0 && courseComplete) {
        withPct.push({ id: en.student_id, batch_id: en.batch_id, name: en.name, email: en.email,
          batch_name: en.batch_name, course_name: en.course_name, attendance_pct: attPct });
      }
    }
    res.json(withPct);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:student_id/issue', requirePerm('issue_certificates'), async (req, res) => {
  try {
    const certNum = await nextCertNumber();
    const today = todayIST();
    const stu = await db.prepare('SELECT * FROM students WHERE id=?').get(req.params.student_id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    // batch_id identifies which enrollment this certificate is for — falls back to the
    // student's current batch when not provided (e.g. issuing right after finishing it)
    const batchId = req.body.batch_id || stu.batch_id;
    const avgScore = (await db.prepare(`SELECT AVG(sub.score * 100.0 / a.total_marks) as avg
      FROM submissions sub JOIN assessments a ON sub.assessment_id=a.id
      WHERE sub.student_id=? AND a.batch_id=? AND sub.score IS NOT NULL`).get(stu.id, batchId)).avg || 0;
    let grade = 'B';
    if (avgScore >= 90) grade = 'A+';
    else if (avgScore >= 80) grade = 'A';
    else if (avgScore >= 70) grade = 'B+';
    const r = await db.prepare('INSERT INTO certificates (student_id,batch_id,cert_number,issued_date,grade,status) VALUES (?,?,?,?,?,?)').run(stu.id, batchId, certNum, today, grade, 'issued');
    const stuInfo = await db.prepare(`SELECT u.name, u.email, s.phone, co.name as course_name
      FROM students s JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON b.id=?  LEFT JOIN courses co ON b.course_id=co.id
      WHERE s.id=?`).get(batchId, stu.id);
    if (stuInfo) {
      notify.notifyCertificateIssued({ studentName: stuInfo.name, studentPhone: stuInfo.phone || '', studentEmail: stuInfo.email || '', certNumber: certNum, courseName: stuInfo.course_name || '', grade }).catch(() => {});
    }
    res.status(201).json({ id: r.lastInsertRowid, cert_number: certNum, grade, issued_date: today, message: 'Certificate issued' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { getAttendanceStats } = require('../lib/attendance-stats');
const { centerScopeIds } = require('../middleware/center-scope');
const { inClause } = require('../middleware/trainer-scope');
const router = express.Router();
router.use(authenticate);

// Scope-aware dashboard for Center Manager (one center) and Regional Manager
// (many centers). Returns headline KPIs limited to the manager's center(s) plus
// a per-center breakdown so a regional manager can compare their sites.
// Admins (or any unscoped user) hitting this endpoint see all centers.
router.get('/manager-dashboard', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const thisMonth = today.slice(0, 7);
    const ids = await centerScopeIds(req.user);            // null => no restriction
    const inList = ids ? inClause(ids) : null;
    const sFilter = inList ? ` AND s.center_id IN (${inList})` : '';   // students alias s
    const bFilter = inList ? ` AND b.center_id IN (${inList})` : '';   // batches alias b

    // Overdue update (bounded to scope is unnecessary — this only flips stale pending rows)
    await db.prepare("UPDATE installments SET status='overdue' WHERE status='pending' AND due_date<?").run(today);

    const activeStudents = (await db.prepare(
      `SELECT COUNT(*) as c FROM students s WHERE s.status='active'${sFilter}`).get()).c;
    const activeBatches = (await db.prepare(
      `SELECT COUNT(*) as c FROM batches b WHERE b.status='active'${bFilter}`).get()).c;
    const sessionsToday = (await db.prepare(
      `SELECT COUNT(*) as c FROM sessions se JOIN batches b ON se.batch_id=b.id WHERE se.date=?${bFilter}`).get(today)).c;
    const sessionsTodayDone = (await db.prepare(
      `SELECT COUNT(*) as c FROM sessions se JOIN batches b ON se.batch_id=b.id WHERE se.date=? AND se.status='completed'${bFilter}`).get(today)).c;
    const monthlyRevenue = (await db.prepare(
      `SELECT COALESCE(SUM(i.amount),0) as t FROM installments i JOIN students s ON i.student_id=s.id
       WHERE i.status='paid' AND to_char(i.paid_date::date,'YYYY-MM')=?${sFilter}`).get(thisMonth)).t || 0;
    const overdueRow = await db.prepare(
      `SELECT COUNT(*) as c, COALESCE(SUM(i.amount),0) as t FROM installments i JOIN students s ON i.student_id=s.id
       WHERE i.status='overdue'${sFilter}`).get();
    const pendingLeaves = inList
      ? (await db.prepare(
          `SELECT COUNT(*) as c FROM leaves l JOIN students s ON l.applicant_id=s.id
           WHERE l.status='pending' AND l.applicant_type='student'${sFilter}`).get()).c
      : (await db.prepare("SELECT COUNT(*) as c FROM leaves WHERE status='pending'").get()).c;
    const certsEligible = (await db.prepare(
      `SELECT COUNT(*) as c FROM certificates ce JOIN students s ON ce.student_id=s.id WHERE ce.status='eligible'${sFilter}`).get()).c;

    // Attendance % across scoped students
    const att = await db.prepare(
      `SELECT COUNT(*) FILTER (WHERE a.status='present') as present, COUNT(*) as total
       FROM attendance a JOIN students s ON a.student_id=s.id WHERE 1=1${sFilter}`).get();
    const avgAttendance = att && att.total > 0 ? Math.round((att.present / att.total) * 100) : 0;

    // Per-center breakdown (only the centers in scope; all centers for admins)
    const centerWhere = inList ? `WHERE ctr.id IN (${inList})` : '';
    const perCenter = await db.prepare(
      `SELECT ctr.id, ctr.name,
        (SELECT COUNT(*) FROM students s WHERE s.center_id=ctr.id AND s.status='active') as active_students,
        (SELECT COUNT(*) FROM batches b WHERE b.center_id=ctr.id AND b.status='active') as active_batches,
        (SELECT COALESCE(SUM(i.amount),0) FROM installments i JOIN students s ON i.student_id=s.id
           WHERE s.center_id=ctr.id AND i.status='paid' AND to_char(i.paid_date::date,'YYYY-MM')=?) as month_revenue,
        (SELECT COALESCE(SUM(i.amount),0) FROM installments i JOIN students s ON i.student_id=s.id
           WHERE s.center_id=ctr.id AND i.status='overdue') as overdue_fees
       FROM centers ctr ${centerWhere} ORDER BY ctr.name`).all(thisMonth);

    res.json({
      scope: ids ? ids : 'all',
      activeStudents, activeBatches, sessionsToday, sessionsTodayDone,
      monthlyRevenue, overdueCount: overdueRow.c, overdueFees: overdueRow.t,
      pendingLeaves, certsEligible, avgAttendance,
      centers: perCenter
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/dashboard', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const thisMonth = today.slice(0, 7);
    const activeStudents = (await db.prepare("SELECT COUNT(*) as c FROM students WHERE status='active'").get()).c;
    const activeBatches = (await db.prepare("SELECT COUNT(*) as c FROM batches WHERE status='active'").get()).c;
    const sessionsToday = (await db.prepare('SELECT COUNT(*) as c FROM sessions WHERE date=?').get(today)).c;
    const sessionsTodayDone = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE date=? AND status='completed'").get(today)).c;
    const monthlyRevenue = (await db.prepare("SELECT SUM(amount) as t FROM installments WHERE status='paid' AND to_char(paid_date::date,'YYYY-MM')=?").get(thisMonth)).t || 0;
    const overdueCount = (await db.prepare("SELECT COUNT(*) as c FROM installments WHERE status='overdue'").get()).c;
    const overdueFees = (await db.prepare("SELECT SUM(amount) as t FROM installments WHERE status='overdue'").get()).t || 0;
    const pendingLeaves = (await db.prepare("SELECT COUNT(*) as c FROM leaves WHERE status='pending'").get()).c;
    const pendingGrading = (await db.prepare('SELECT COUNT(*) as c FROM submissions WHERE score IS NULL').get()).c;
    const allAtt = (await db.prepare("SELECT COUNT(*) as t FROM attendance WHERE status='present'").get()).t;
    const totalPossible = (await db.prepare('SELECT COUNT(*) as t FROM attendance').get()).t;
    const avgAttendance = totalPossible > 0 ? Math.round((allAtt / totalPossible) * 100) : 0;
    const certsEligible = (await db.prepare("SELECT COUNT(*) as c FROM certificates WHERE status='eligible'").get()).c;
    res.json({ activeStudents, activeBatches, sessionsToday, sessionsTodayDone, monthlyRevenue, overdueCount, overdueFees, pendingLeaves, pendingGrading, avgAttendance, certsEligible });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/revenue', async (req, res) => {
  try {
    const thisMonth = new Date().toISOString().slice(0, 7);
    const totalRev = (await db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM installments WHERE status='paid'").get()).t;
    const monthRev = (await db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM installments WHERE status='paid' AND to_char(paid_date::date,'YYYY-MM')=?").get(thisMonth)).t;
    const pending = (await db.prepare("SELECT COALESCE(SUM(amount),0) as t FROM installments WHERE status IN ('pending','overdue')").get()).t;
    const paidStudents = (await db.prepare("SELECT COUNT(DISTINCT student_id) as c FROM installments WHERE status='paid'").get()).c;
    const avgPerStudent = paidStudents > 0 ? Math.round(totalRev / paidStudents) : 0;
    const byMonth = await db.prepare("SELECT to_char(paid_date::date,'YYYY-MM') as month, SUM(amount) as collected FROM installments WHERE status='paid' GROUP BY month ORDER BY month ASC LIMIT 12").all();
    const byCenter = await db.prepare("SELECT ctr.name as center, SUM(i.amount) as collected FROM installments i JOIN students s ON i.student_id=s.id JOIN centers ctr ON s.center_id=ctr.id WHERE i.status='paid' GROUP BY ctr.id ORDER BY collected DESC").all();
    const byCourse = await db.prepare("SELECT c.name as course, SUM(i.amount) as collected, COUNT(DISTINCT s.id) as students FROM installments i JOIN students s ON i.student_id=s.id JOIN batches b ON s.batch_id=b.id JOIN courses c ON b.course_id=c.id WHERE i.status='paid' GROUP BY c.id ORDER BY collected DESC").all();
    const byBatch = await db.prepare(`SELECT b.name as batch, COUNT(DISTINCT s.id) as students,
      COALESCE(SUM(CASE WHEN i.status='paid' THEN i.amount ELSE 0 END),0) as collected,
      COALESCE(SUM(CASE WHEN i.status IN ('pending','overdue') THEN i.amount ELSE 0 END),0) as outstanding
      FROM batches b JOIN students s ON s.batch_id=b.id JOIN installments i ON i.student_id=s.id
      GROUP BY b.id ORDER BY collected DESC`).all();
    res.json({
      total_revenue: totalRev, monthly_revenue: monthRev, pending, avg_per_student: avgPerStudent,
      by_month: byMonth, by_center: byCenter, by_course: byCourse, by_batch: byBatch
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/batch-completion', async (req, res) => {
  try {
    const batches = await db.prepare("SELECT b.*, c.name as course_name FROM batches b JOIN courses c ON b.course_id=c.id WHERE b.status='active'").all();
    const result = [];
    for (const b of batches) {
      const done = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(b.id)).c;
      const pct = b.total_sessions > 0 ? Math.round((done / b.total_sessions) * 100) : 0;
      const studentCount = (await db.prepare("SELECT COUNT(*) as c FROM students WHERE batch_id=? AND status='active'").get(b.id)).c;
      result.push({ ...b, sessions_done: done, completion_pct: pct, student_count: studentCount });
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/trainer-hours', async (req, res) => {
  try {
    const rows = await db.prepare("SELECT u.name as trainer_name, t.trainer_code, COUNT(s.id) as sessions_conducted FROM trainers t JOIN users u ON t.user_id=u.id LEFT JOIN sessions s ON s.trainer_id=t.id GROUP BY t.id, u.name ORDER BY sessions_conducted DESC").all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /reports/mis-full - single call for all MIS card stats
router.get('/mis-full', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const thisMonth = today.slice(0, 7);

    const overdueAmt = (await db.prepare("SELECT SUM(amount) as t FROM installments WHERE status='overdue'").get()).t || 0;
    const overdueCount = (await db.prepare("SELECT COUNT(DISTINCT student_id) as c FROM installments WHERE status='overdue'").get()).c;
    const noBatch = (await db.prepare("SELECT COUNT(*) as c FROM students WHERE status='active' AND (batch_id IS NULL OR batch_id NOT IN (SELECT id FROM batches))").get()).c;
    const activeBatches = (await db.prepare("SELECT COUNT(*) as c FROM batches WHERE status='active'").get()).c;
    const completedBatches = (await db.prepare("SELECT COUNT(*) as c FROM batches WHERE status='completed'").get()).c;
    const upcomingBatches = (await db.prepare("SELECT COUNT(*) as c FROM batches WHERE status='upcoming'").get()).c;
    const totalSessions = (await db.prepare('SELECT COUNT(*) as c FROM sessions').get()).c;
    const completedSessions = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE status='completed'").get()).c;
    const attPresent = (await db.prepare("SELECT COUNT(*) as c FROM attendance WHERE status='present'").get()).c;
    const attTotal = (await db.prepare('SELECT COUNT(*) as c FROM attendance').get()).c;
    const avgAttendance = attTotal > 0 ? Math.round((attPresent / attTotal) * 100) : 0;

    const activeBatchList = await db.prepare("SELECT id FROM batches WHERE status='active'").all();
    let batchesBelowThreshold = 0;
    for (const b of activeBatchList) {
      const sess = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(b.id)).c;
      if (sess === 0) continue;
      const students = await db.prepare('SELECT id FROM students WHERE batch_id=?').all(b.id);
      if (!students.length) continue;
      let present = 0, possible = 0;
      for (const s of students) {
        present += (await db.prepare("SELECT COUNT(*) as c FROM attendance WHERE student_id=? AND status='present'").get(s.id)).c;
        possible += sess;
      }
      if (possible > 0 && Math.round((present / possible) * 100) < 70) batchesBelowThreshold++;
    }

    const trainerHoursMonth = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE status='completed' AND to_char(date::date,'YYYY-MM')=?").get(thisMonth)).c;

    const batchComps = await db.prepare("SELECT total_sessions, (SELECT COUNT(*) FROM sessions WHERE batch_id=batches.id AND status='completed') as done FROM batches WHERE status='active' AND total_sessions > 0").all();
    const avgCompletion = batchComps.length ? Math.round(batchComps.reduce((sum, b) => sum + Math.min(100, Math.round((b.done / b.total_sessions) * 100)), 0) / batchComps.length) : 0;

    const certIssued = (await db.prepare("SELECT COUNT(*) as c FROM certificates WHERE status='issued'").get()).c;
    const certEligible = (await db.prepare("SELECT COUNT(DISTINCT s.id) as c FROM students s JOIN batches b ON s.batch_id=b.id WHERE s.status='active' AND NOT EXISTS (SELECT 1 FROM certificates WHERE student_id=s.id AND status='issued') AND b.total_sessions > 0 AND (SELECT COUNT(*) FROM sessions WHERE batch_id=b.id AND status='completed') >= b.total_sessions AND (SELECT COUNT(*) FROM installments WHERE student_id=s.id AND status IN ('pending','overdue'))=0").get()).c;
    const certPendingTotal = (await db.prepare("SELECT COUNT(DISTINCT s.id) as c FROM students s WHERE s.status='active' AND NOT EXISTS (SELECT 1 FROM certificates WHERE student_id=s.id AND status='issued')").get()).c;
    const certPending = Math.max(0, certPendingTotal - certEligible);

    const totalLeads = (await db.prepare('SELECT COUNT(*) as c FROM leads').get()).c;
    const convertedLeads = (await db.prepare("SELECT COUNT(*) as c FROM leads WHERE stage='converted'").get()).c;
    const conversionPct = totalLeads > 0 ? Math.round((convertedLeads / totalLeads) * 100) : 0;
    const hotLeads = (await db.prepare("SELECT COUNT(*) as c FROM leads WHERE stage='hot-lead'").get()).c;

    res.json({
      overdue_fees: overdueAmt, overdue_count: overdueCount,
      no_batch_students: noBatch,
      active_batches: activeBatches, completed_batches: completedBatches, upcoming_batches: upcomingBatches,
      total_sessions: totalSessions, completed_sessions: completedSessions,
      avg_attendance: avgAttendance, batches_below_threshold: batchesBelowThreshold,
      trainer_hours_month: trainerHoursMonth,
      avg_completion: avgCompletion,
      cert_eligible: certEligible, cert_issued: certIssued, cert_pending: certPending,
      total_leads: totalLeads, converted_leads: convertedLeads, conversion_pct: conversionPct, hot_leads: hotLeads
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /reports/at-risk - students with attendance <75% vs completed sessions, or overdue fees
router.get('/at-risk', async (req, res) => {
  try {
    const students = await db.prepare("SELECT s.*, u.name, b.name as batch_name FROM students s JOIN users u ON s.user_id=u.id JOIN batches b ON s.batch_id=b.id WHERE s.status='active'").all();
    const result = [];
    for (const s of students) {
      const stats = await getAttendanceStats(s.id, s.batch_id);
      const feesDue = await db.prepare("SELECT COUNT(*) as c, COALESCE(SUM(amount),0) as amt FROM installments WHERE student_id=? AND status IN ('pending','overdue')").get(s.id);
      const attPct = stats.sessions_occurred > 0 ? stats.present_pct : null;
      const lowAtt = attPct !== null && attPct < 75;
      const feeRisk = feesDue.c > 0;
      if (!lowAtt && !feeRisk) continue;
      const reasons = [];
      if (lowAtt) reasons.push('Attendance ' + attPct + '%');
      if (feeRisk) reasons.push('Fees due Rs.' + Math.round(feesDue.amt));
      result.push({
        id: s.id, name: s.name, batch_name: s.batch_name, phone: s.phone,
        attendance_pct: attPct, fees_due: feesDue.c, fees_amount: feesDue.amt,
        risk_level: (lowAtt && attPct < 60) || (feeRisk && feesDue.amt > 10000) ? 'critical' : 'warning',
        reasons
      });
    }
    result.sort((a, b) => {
      if (a.risk_level !== b.risk_level) return a.risk_level === 'critical' ? -1 : 1;
      return (a.attendance_pct || 100) - (b.attendance_pct || 100);
    });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /reports/trainer-effectiveness
router.get('/trainer-effectiveness', async (req, res) => {
  try {
    const trainers = await db.prepare("SELECT u.id, u.name, u.email, t.id as trainer_id FROM users u JOIN trainers t ON t.user_id=u.id WHERE u.role='trainer'").all();
    const result = [];
    for (const tr of trainers) {
      const sessions = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE trainer_id=? AND status='completed'").get(tr.id)).c;
      const batches = await db.prepare("SELECT b.*, (SELECT COUNT(*) FROM students WHERE batch_id=b.id AND status='active') as student_count FROM batches b WHERE b.trainer_id=? AND b.status='active'").all(tr.trainer_id);
      const totalStudents = batches.reduce((s, b) => s + b.student_count, 0);
      let attSum = 0, attCount = 0;
      for (const b of batches) {
        const studIds = await db.prepare('SELECT id FROM students WHERE batch_id=?').all(b.id);
        for (const s of studIds) {
          const stats = await getAttendanceStats(s.id, b.id);
          if (stats.sessions_occurred === 0) continue;
          attSum += stats.present_pct;
          attCount++;
        }
      }
      const avgAtt = attCount > 0 ? Math.round(attSum / attCount) : null;
      const compData = [];
      for (const b of batches) {
        const done = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(b.id)).c;
        compData.push(b.total_sessions > 0 ? Math.round((done / b.total_sessions) * 100) : 0);
      }
      const avgComp = compData.length ? Math.round(compData.reduce((s, v) => s + v, 0) / compData.length) : null;
      result.push({ id: tr.id, name: tr.name, email: tr.email, sessions_conducted: sessions, active_batches: batches.length, total_students: totalStudents, avg_attendance_pct: avgAtt, avg_completion_pct: avgComp });
    }
    result.sort((a, b) => b.sessions_conducted - a.sessions_conducted);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /reports/fees-overdue - detailed overdue installments
router.get('/fees-overdue', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    await db.prepare("UPDATE installments SET status='overdue' WHERE status='pending' AND due_date<?").run(today);
    const rows = await db.prepare("SELECT i.*, u.name as student_name, s.student_code, s.phone, b.name as batch_name, (CURRENT_DATE - i.due_date::date) as days_overdue FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id WHERE i.status='overdue' ORDER BY i.due_date ASC").all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /reports/cert-pipeline - full cert status per active student
router.get('/cert-pipeline', async (req, res) => {
  try {
    const students = await db.prepare("SELECT s.*, u.name, b.name as batch_name, b.total_sessions, co.name as course_name, co.duration_months FROM students s JOIN users u ON s.user_id=u.id JOIN batches b ON s.batch_id=b.id JOIN courses co ON b.course_id=co.id WHERE s.status='active' ORDER BY u.name").all();
    const result = [];
    for (const s of students) {
      const cert = await db.prepare("SELECT * FROM certificates WHERE student_id=? ORDER BY id DESC LIMIT 1").get(s.id);
      const compSess = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(s.batch_id)).c;
      const present = (await db.prepare("SELECT COUNT(*) as c FROM attendance WHERE student_id=? AND status='present'").get(s.id)).c;
      const feesDue = (await db.prepare("SELECT COUNT(*) as c FROM installments WHERE student_id=? AND status IN ('pending','overdue')").get(s.id)).c;
      const attPct = compSess > 0 ? Math.round((present / compSess) * 100) : 0;
      const completion = s.total_sessions > 0 ? Math.min(100, Math.round((compSess / s.total_sessions) * 100)) : 0;
      let status = 'pending';
      if (cert && cert.status === 'issued') status = 'issued';
      else if (completion >= 100 && attPct >= 75 && feesDue === 0) status = 'eligible';
      else if (completion < 100) status = 'pending_completion';
      else if (attPct < 75) status = 'pending_attendance';
      else if (feesDue > 0) status = 'pending_fees';
      result.push({ id: s.id, name: s.name, batch_name: s.batch_name, course_name: s.course_name, attendance_pct: attPct, completion_pct: completion, fees_due: feesDue, cert_status: status, cert_number: cert ? cert.cert_number : null, issued_date: cert ? cert.issued_date : null, cert_grade: cert ? cert.grade : null });
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { getAttendanceStats } = require('../lib/attendance-stats');
const { centerScopeIds } = require('../middleware/center-scope');
const { inClause } = require('../middleware/trainer-scope');
const { todayIST, monthIST } = require('../lib/ist');
const router = express.Router();
router.use(authenticate);

// Scope-aware dashboard for Center Manager (one center) and Regional Manager
// (many centers). Returns headline KPIs limited to the manager's center(s) plus
// a per-center breakdown so a regional manager can compare their sites.
// Admins (or any unscoped user) hitting this endpoint see all centers.
router.get('/manager-dashboard', async (req, res) => {
  try {
    const today = todayIST();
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
    const today = todayIST();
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
    const thisMonth = monthIST();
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
      // Same rule as GET /batches: measure against the live session rows, not the stored
      // batches.total_sessions, which drifts and pushed the bar past 100%.
      const live = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status<>'suspended'").get(b.id)).c;
      const pct = live > 0 ? Math.round((done / live) * 100) : 0;
      const studentCount = (await db.prepare("SELECT COUNT(*) as c FROM students WHERE batch_id=? AND status='active'").get(b.id)).c;
      result.push({ ...b, sessions_done: done, sessions_count: live, completion_pct: pct, student_count: studentCount });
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
    const today = todayIST();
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
    const today = todayIST();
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

// GET /reports/master-database — the wide "candidate-wise master" report: one row
// per student record, joining identity + current batch + latest completed module +
// course/fee + hours + installments (pivoted 1..5, with overflow) + status + certs.
// Mirrors the uploaded "ERP Candidates wise" template. Respects centre scope.
router.get('/master-database', async (req, res) => {
  try {
    // Keep pending→overdue status current so the fee-status column is accurate.
    const today = todayIST();
    await db.prepare("UPDATE installments SET status='overdue' WHERE status='pending' AND due_date<?").run(today);

    const params = [];
    let scope = '';
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) { scope = ' AND s.center_id IN (' + inClause(centerIds) + ')'; }

    const rows = await db.prepare(`
      SELECT
        s.id AS student_id, s.student_code, s.admission_date, s.phone AS student_phone,
        s.total_fee AS offered_fee, s.base_fee AS actual_fee, s.status AS student_status,
        u.name AS student_name, u.email AS student_email,
        ctr.name AS center_name,
        cb.id AS cur_batch_id, cb.name AS cur_batch_name, cb.mode AS cur_mode,
        cb.start_date AS cur_start, cb.end_date AS cur_end, cb.time_slot AS cur_time,
        cb.hours_per_day AS cur_hpd, cb.total_sessions AS cur_total_sessions,
        cco.name AS cur_course_name,
        cfu.name AS cur_faculty,
        (SELECT COUNT(*) FROM sessions WHERE batch_id=cb.id AND status='completed') AS cur_sessions_done,
        comp.batch_id   AS comp_batch_id,
        comp.batch_name AS comp_batch_name,
        comp.mode       AS comp_mode,
        comp.start_date AS comp_start,
        comp.end_date   AS comp_end,
        comp.course_name AS comp_course_name,
        comp.faculty    AS comp_faculty,
        (SELECT invoice_number FROM invoices WHERE student_id=s.id
           ORDER BY COALESCE(is_cancelled,0) ASC, id DESC LIMIT 1) AS invoice_number,
        (SELECT COALESCE(SUM(amount),0) FROM installments
           WHERE student_id=s.id AND status='paid' AND COALESCE(is_cancelled,0)=0) AS paid_amount,
        (SELECT COALESCE(SUM(amount),0) FROM installments
           WHERE student_id=s.id AND status IN ('pending','overdue')) AS pending_amount,
        (SELECT COUNT(*) FROM installments WHERE student_id=s.id AND status='overdue') AS overdue_count,
        (SELECT COUNT(*) FROM certificates WHERE student_id=s.id AND status='issued') AS certs_issued,
        (SELECT COUNT(*) FROM enrollments WHERE student_id=s.id AND status='completed') AS modules_completed,
        (SELECT COUNT(*) FROM enrollments WHERE student_id=s.id AND status='active') AS modules_active
      FROM students s
      JOIN users u ON s.user_id=u.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      LEFT JOIN batches cb ON s.batch_id=cb.id
      LEFT JOIN courses cco ON cb.course_id=cco.id
      LEFT JOIN trainers ct ON cb.trainer_id=ct.id
      LEFT JOIN users cfu ON ct.user_id=cfu.id
      LEFT JOIN LATERAL (
        SELECT e.batch_id, b2.name AS batch_name, b2.mode, b2.start_date, b2.end_date,
               co2.name AS course_name, fu2.name AS faculty
        FROM enrollments e
        JOIN batches b2 ON e.batch_id=b2.id
        LEFT JOIN courses co2 ON b2.course_id=co2.id
        LEFT JOIN trainers tr2 ON b2.trainer_id=tr2.id
        LEFT JOIN users fu2 ON tr2.user_id=fu2.id
        WHERE e.student_id=s.id AND e.status='completed'
        ORDER BY e.ended_date DESC NULLS LAST, e.id DESC
        LIMIT 1
      ) comp ON true
      WHERE 1=1${scope}
      ORDER BY ctr.name NULLS LAST, s.id`).all(...params);

    // Pull every installment for the returned students in one query, then pivot
    // 1..5 into fixed slots (template layout); anything beyond 5 goes to an overflow
    // summary so no payment is ever dropped for students on longer plans.
    const ids = rows.map(r => r.student_id);
    const instByStudent = {};
    if (ids.length) {
      const insts = await db.prepare(
        `SELECT student_id, installment_number, amount, due_date, paid_date, status,
                receipt_number, reference_number, is_cancelled
         FROM installments WHERE student_id IN (${inClause(ids)})
         ORDER BY student_id, installment_number, id`).all();
      for (const it of insts) {
        (instByStudent[it.student_id] = instByStudent[it.student_id] || []).push(it);
      }
    }

    const out = rows.map((r, idx) => {
      const hpd = Number(r.cur_hpd || 0);
      const totalHours = Math.round((Number(r.cur_total_sessions || 0)) * hpd);
      const hrsDelivered = Math.round((Number(r.cur_sessions_done || 0)) * hpd);
      const hrsPending = Math.max(0, totalHours - hrsDelivered);

      // Fee status: OVERDUE if any overdue, NODUE if nothing pending, else DUE.
      let feeStatus = 'DUE';
      if (Number(r.overdue_count || 0) > 0) feeStatus = 'OVERDUE';
      else if (Number(r.pending_amount || 0) <= 0) feeStatus = 'NODUE';

      const insts = (instByStudent[r.student_id] || []).filter(i => Number(i.is_cancelled) !== 1);
      const slot = {};
      const receipts = [];
      for (let n = 1; n <= 5; n++) {
        const it = insts.find(i => Number(i.installment_number) === n);
        slot['inst' + n + '_amt']  = it ? Number(it.amount || 0) : '';
        slot['inst' + n + '_due']  = it ? (it.due_date || '') : '';
        slot['inst' + n + '_recd'] = it ? (it.status === 'paid' ? Number(it.amount || 0) : 0) : '';
        if (it && it.receipt_number) receipts.push(it.receipt_number);
      }
      const extra = insts.filter(i => Number(i.installment_number) > 5);
      const extraSummary = extra.map(i =>
        '#' + i.installment_number + ' ' + Number(i.amount || 0) +
        ' due ' + (i.due_date || '-') + ' (' + (i.status || '') + ')').join(' | ');
      extra.forEach(i => { if (i.receipt_number) receipts.push(i.receipt_number); });

      return {
        sl_no: idx + 1,
        center: r.center_name || '',
        admission_date: r.admission_date || '',
        student_erp_id: r.student_code || '',
        name: r.student_name || '',
        contact: r.student_phone || '',
        email: r.student_email || '',
        cur_course: r.cur_course_name || '',
        cur_faculty: r.cur_faculty || '',
        cur_batch_id: r.cur_batch_id || '',
        cur_mode: r.cur_mode || '',
        cur_start: r.cur_start || '',
        cur_end: r.cur_end || '',
        comp_course: r.comp_course_name || '',
        comp_faculty: r.comp_faculty || '',
        comp_batch_id: r.comp_batch_id || '',
        comp_mode: r.comp_mode || '',
        comp_start: r.comp_start || '',
        comp_end: r.comp_end || '',
        invoice_number: r.invoice_number || '',
        actual_fee: r.actual_fee != null ? Number(r.actual_fee) : '',
        offered_fee: r.offered_fee != null ? Number(r.offered_fee) : '',
        batch_timings: r.cur_time || '',
        hours_per_day: hpd || '',
        total_hours: totalHours || '',
        hrs_delivered: hrsDelivered || '',
        hrs_pending: hrsPending || '',
        paid_amount: Number(r.paid_amount || 0),
        pending_amount: Number(r.pending_amount || 0),
        ...slot,
        extra_installments: extraSummary,
        receipt_numbers: receipts.join(', '),
        fee_status: feeStatus,
        modules_completed: Number(r.modules_completed || 0),
        modules_active: Number(r.modules_active || 0),
        certs_issued: Number(r.certs_issued || 0)
      };
    });

    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /reports/master-student-wise — module-wise master report. One row per
// student record (each admission/invoice). The student's course is broken into
// its syllabus MODULES when it has them (each module is an "ongoing" or
// "completed" unit judged by that batch's session progress); if the course has
// NO modules, the COURSE itself is the unit. Prior completed enrolments (other
// finished courses) also appear as completed blocks. Installments are returned
// in FULL (never capped) with per-installment receipt numbers. The grouped
// two-row-header CSV — with as many Completed and Installment blocks as the data
// needs — is assembled on the front end from this structured payload. Respects
// centre scope. Degrades gracefully (course-level) if module tables are absent.
router.get('/master-student-wise', async (req, res) => {
  try {
    const today = todayIST();
    await db.prepare("UPDATE installments SET status='overdue' WHERE status='pending' AND due_date<?").run(today);

    const params = [];
    let scope = '';
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) { scope = ' AND s.center_id IN (' + inClause(centerIds) + ')'; }

    const rows = await db.prepare(`
      SELECT
        s.id AS student_id, s.student_code, s.admission_date, s.phone AS student_phone,
        s.total_fee AS offered_fee, s.base_fee AS actual_fee, s.status AS student_status,
        u.name AS student_name, u.email AS student_email,
        ctr.name AS center_name,
        cb.id AS cur_batch_id, cb.name AS cur_batch_name, cb.mode AS cur_mode,
        cb.start_date AS cur_start, cb.end_date AS cur_end, cb.time_slot AS cur_time,
        cb.hours_per_day AS cur_hpd, cb.total_sessions AS cur_total_sessions,
        cb.status AS cur_batch_status, cb.course_id AS cur_course_id,
        cco.name AS cur_course_name,
        cfu.name AS cur_faculty,
        (SELECT COUNT(*) FROM sessions WHERE batch_id=cb.id AND status='completed') AS cur_sessions_done,
        (SELECT invoice_number FROM invoices WHERE student_id=s.id
           ORDER BY COALESCE(is_cancelled,0) ASC, id DESC LIMIT 1) AS invoice_number,
        (SELECT COALESCE(SUM(amount),0) FROM installments
           WHERE student_id=s.id AND status='paid' AND COALESCE(is_cancelled,0)=0) AS paid_amount,
        (SELECT COALESCE(SUM(amount),0) FROM installments
           WHERE student_id=s.id AND status IN ('pending','overdue')) AS pending_amount,
        (SELECT COUNT(*) FROM installments WHERE student_id=s.id AND status='overdue' AND COALESCE(is_cancelled,0)=0) AS overdue_count,
        (SELECT COUNT(*) FROM certificates WHERE student_id=s.id AND status='issued') AS certs_issued
      FROM students s
      JOIN users u ON s.user_id=u.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      LEFT JOIN batches cb ON s.batch_id=cb.id
      LEFT JOIN courses cco ON cb.course_id=cco.id
      LEFT JOIN trainers ct ON cb.trainer_id=ct.id
      LEFT JOIN users cfu ON ct.user_id=cfu.id
      WHERE 1=1${scope}
      ORDER BY ctr.name NULLS LAST, s.id`).all(...params);

    const studentIds = rows.map(r => r.student_id);
    const batchIds = [...new Set(rows.map(r => r.cur_batch_id).filter(Boolean))];
    const courseIds = [...new Set(rows.map(r => r.cur_course_id).filter(Boolean))];

    // All (non-cancelled) installments per student, in schedule order.
    const instByStudent = {};
    if (studentIds.length) {
      const insts = await db.prepare(
        `SELECT student_id, installment_number, amount, due_date, paid_date, status,
                receipt_number, is_cancelled
         FROM installments WHERE student_id IN (${inClause(studentIds)})
         ORDER BY student_id, installment_number, id`).all();
      for (const it of insts) {
        if (Number(it.is_cancelled) === 1) continue;
        (instByStudent[it.student_id] = instByStudent[it.student_id] || []).push(it);
      }
    }

    // Syllabus modules per course (ordered). Absent table -> no modules (course-level).
    const modsByCourse = {};
    if (courseIds.length) {
      let mods = [];
      try {
        mods = await db.prepare(
          `SELECT id, course_id, module_number, title FROM syllabus_modules
           WHERE course_id IN (${inClause(courseIds)}) ORDER BY course_id, module_number, id`).all();
      } catch (e) { mods = []; }
      for (const m of mods) (modsByCourse[m.course_id] = modsByCourse[m.course_id] || []).push(m);
    }

    // Per-(batch,module) session progress: total vs completed.
    const progByBatchMod = {};
    if (batchIds.length) {
      let sc = [];
      try {
        sc = await db.prepare(
          `SELECT batch_id, module_id, COUNT(*) AS total,
                  COUNT(*) FILTER (WHERE status='completed') AS done
           FROM sessions WHERE batch_id IN (${inClause(batchIds)}) AND module_id IS NOT NULL
           GROUP BY batch_id, module_id`).all();
      } catch (e) { sc = []; }
      for (const r of sc) progByBatchMod[r.batch_id + ':' + r.module_id] = { total: Number(r.total || 0), done: Number(r.done || 0) };
    }

    // Per-(batch,module) faculty + mode override.
    const facByBatchMod = {};
    if (batchIds.length) {
      let bmt = [];
      try {
        bmt = await db.prepare(
          `SELECT bmt.batch_id, bmt.module_id, bmt.mode, u.name AS trainer_name
           FROM batch_module_trainers bmt
           LEFT JOIN trainers t ON bmt.trainer_id=t.id
           LEFT JOIN users u ON t.user_id=u.id
           WHERE bmt.batch_id IN (${inClause(batchIds)})`).all();
      } catch (e) { bmt = []; }
      for (const r of bmt) facByBatchMod[r.batch_id + ':' + r.module_id] = { trainer_name: r.trainer_name, mode: r.mode };
    }

    // Completed enrolments (courses finished in OTHER batches) per student.
    const compByStudent = {};
    if (studentIds.length) {
      let comps = [];
      try {
        comps = await db.prepare(
          `SELECT e.student_id, e.batch_id, e.ended_date,
                  b.mode, b.start_date, b.end_date,
                  co.name AS course_name, fu.name AS faculty
           FROM enrollments e
           JOIN batches b ON e.batch_id=b.id
           LEFT JOIN courses co ON b.course_id=co.id
           LEFT JOIN trainers tr ON b.trainer_id=tr.id
           LEFT JOIN users fu ON tr.user_id=fu.id
           WHERE e.student_id IN (${inClause(studentIds)}) AND e.status='completed'
           ORDER BY e.ended_date NULLS LAST, e.id`).all();
      } catch (e) { comps = []; }
      for (const c of comps) (compByStudent[c.student_id] = compByStudent[c.student_id] || []).push(c);
    }

    const out = rows.map((r) => {
      const hpd = Number(r.cur_hpd || 0);
      const totalHours = Math.round((Number(r.cur_total_sessions || 0)) * hpd);
      const hrsDelivered = Math.round((Number(r.cur_sessions_done || 0)) * hpd);
      const hrsPending = Math.max(0, totalHours - hrsDelivered);

      let feeStatus = 'DUE';
      if (Number(r.overdue_count || 0) > 0) feeStatus = 'OVERDUE';
      else if (Number(r.pending_amount || 0) <= 0) feeStatus = 'NO DUE';

      const insts = (instByStudent[r.student_id] || []).slice()
        .sort((a, b) => (Number(a.installment_number) || 0) - (Number(b.installment_number) || 0));
      const installments = insts.map(it => ({
        amt: it.amount != null ? Number(it.amount) : '',
        due_date: it.due_date || '',
        amt_received: it.status === 'paid' ? Number(it.amount || 0) : 0,
        received_date: it.status === 'paid' ? (it.paid_date || '') : '',
        receipt_number: (it.status === 'paid' && it.receipt_number) ? it.receipt_number : ''
      }));

      const mods = (r.cur_course_id && modsByCourse[r.cur_course_id]) ? modsByCourse[r.cur_course_id] : [];
      const facFor = (mid) => (r.cur_batch_id && facByBatchMod[r.cur_batch_id + ':' + mid]) || null;
      let ongoing = null;
      const completed = [];
      const totalModules = mods.length;
      let doneModules = 0;
      let curCourseCompleted = false;

      if (r.cur_batch_id && mods.length) {
        const enriched = mods.map(m => {
          const p = progByBatchMod[r.cur_batch_id + ':' + m.id] || { total: 0, done: 0 };
          let status = 'pending';
          if (p.total > 0 && p.done >= p.total) status = 'completed';
          else if (p.done > 0) status = 'ongoing';
          return { m, status };
        });
        doneModules = enriched.filter(e => e.status === 'completed').length;
        for (const e of enriched) {
          if (e.status !== 'completed') continue;
          const f = facFor(e.m.id);
          completed.push({
            name: e.m.title || '', faculty: (f && f.trainer_name) || r.cur_faculty || '',
            batch_id: r.cur_batch_id || '', mode: (f && f.mode) || r.cur_mode || '',
            start: r.cur_start || '', end: r.cur_end || ''
          });
        }
        let og = enriched.find(e => e.status === 'ongoing');
        if (!og && r.cur_batch_status !== 'completed') og = enriched.find(e => e.status === 'pending');
        if (og) {
          const f = facFor(og.m.id);
          ongoing = {
            name: og.m.title || '', faculty: (f && f.trainer_name) || r.cur_faculty || '',
            batch_id: r.cur_batch_id || '', mode: (f && f.mode) || r.cur_mode || '',
            start: r.cur_start || '', end: r.cur_end || ''
          };
        }
      } else if (r.cur_batch_id) {
        const courseDone = r.cur_batch_status === 'completed' ||
          (Number(r.cur_total_sessions || 0) > 0 && Number(r.cur_sessions_done || 0) >= Number(r.cur_total_sessions || 0));
        const block = {
          name: r.cur_course_name || '', faculty: r.cur_faculty || '',
          batch_id: r.cur_batch_id || '', mode: r.cur_mode || '',
          start: r.cur_start || '', end: r.cur_end || ''
        };
        if (courseDone) { completed.push(block); curCourseCompleted = true; } else { ongoing = block; }
      }

      const priorComps = (compByStudent[r.student_id] || []).filter(c => Number(c.batch_id) !== Number(r.cur_batch_id));
      for (const c of priorComps) {
        completed.push({
          name: c.course_name || '', faculty: c.faculty || '',
          batch_id: c.batch_id || '', mode: c.mode || '',
          start: c.start_date || '', end: c.end_date || c.ended_date || ''
        });
      }

      return {
        center: r.center_name || '', admission_date: r.admission_date || '',
        erp_id: r.student_code || '', name: r.student_name || '',
        contact: r.student_phone || '', email: r.student_email || '',
        ongoing, completed,
        invoice_number: r.invoice_number || '',
        actual_fee: r.actual_fee != null ? Number(r.actual_fee) : '',
        offered_fee: r.offered_fee != null ? Number(r.offered_fee) : '',
        batch_timings: r.cur_time || '', hours_per_day: hpd || '',
        total_hours: totalHours || '', hrs_delivered: hrsDelivered || '', hrs_pending: hrsPending || '',
        total_paid: Number(r.paid_amount || 0), total_pending: Number(r.pending_amount || 0),
        installments,
        fee_status: feeStatus,
        modules_completed: totalModules > 0 ? (doneModules + ' of ' + totalModules) : '0',
        courses_completed: priorComps.length + (curCourseCompleted ? 1 : 0),
        certs_issued: Number(r.certs_issued || 0)
      };
    });

    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

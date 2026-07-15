const { db } = require('../database');

// Present/absent are counted against sessions that have already happened (date <= today),
// not against however many sessions a trainer has manually flagged 'completed' — that flag
// only gets set by the trainer's bulk-mark-attendance action and drifts out of sync with real
// attendance records (QR self-check-in and code check-in never touch it), which is how a
// student could end up showing e.g. 200% attendance.
async function getAttendanceStats(studentId, batchId) {
  const today = new Date().toISOString().split('T')[0];
  const occurred = Number((await db.prepare(
    'SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND date<=?'
  ).get(batchId, today)).c);
  const present = Number((await db.prepare(
    `SELECT COUNT(DISTINCT a.session_id) as c FROM attendance a JOIN sessions s ON a.session_id=s.id
     WHERE a.student_id=? AND a.batch_id=? AND a.status='present' AND s.date<=?`
  ).get(studentId, batchId, today)).c);
  const absent = Math.max(0, occurred - present);
  return {
    sessions_occurred: occurred,
    sessions_present: present,
    sessions_absent: absent,
    present_pct: occurred > 0 ? Math.round((present / occurred) * 100) : 0,
    absent_pct: occurred > 0 ? Math.round((absent / occurred) * 100) : 0,
  };
}

// Per-session breakdown for the "click the % to see detail" drill-down: every session that
// has occurred so far for this batch, tagged Present or Absent for this specific student.
async function getAttendanceBreakdown(studentId, batchId) {
  const today = new Date().toISOString().split('T')[0];
  const sessions = await db.prepare(
    `SELECT id, session_number, date, start_time, end_time,
        COALESCE(topic_covered, planned_topic) as topic
     FROM sessions WHERE batch_id=? AND date<=? ORDER BY date, start_time`
  ).all(batchId, today);
  const presentRows = await db.prepare(
    "SELECT DISTINCT session_id FROM attendance WHERE student_id=? AND batch_id=? AND status='present'"
  ).all(studentId, batchId);
  const presentIds = new Set(presentRows.map(r => r.session_id));
  return sessions.map(s => ({ ...s, status: presentIds.has(s.id) ? 'present' : 'absent' }));
}

module.exports = { getAttendanceStats, getAttendanceBreakdown };

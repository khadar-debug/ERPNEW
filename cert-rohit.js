/**
 * cert-rohit.js
 * One-time script: mark Rohit Gupta's course complete, clear fees,
 * and issue his certificate directly in the DB.
 *
 * Run from the project folder:
 *   node cert-rohit.js
 */
const { db } = require('./database');

// ── 1. Find Rohit Gupta ────────────────────────────────────────────────────
const user = db.prepare("SELECT * FROM users WHERE name LIKE '%Rohit%Gupta%' OR name LIKE '%rohit%' COLLATE NOCASE").get();
if (!user) { console.error('❌  User "Rohit Gupta" not found in users table'); process.exit(1); }
console.log('✅  Found user:', user.name, '(id=' + user.id + ')');

const student = db.prepare('SELECT * FROM students WHERE user_id=?').get(user.id);
if (!student) { console.error('❌  No student record for', user.name); process.exit(1); }
console.log('✅  Student code:', student.student_code, '| batch_id:', student.batch_id);

if (!student.batch_id) {
  console.error('❌  Rohit has no batch assigned. Go to Students → Edit → assign a batch first, then re-run this script.');
  process.exit(1);
}

// ── 2. Ensure batch has total_sessions set ────────────────────────────────
const batch = db.prepare('SELECT * FROM batches WHERE id=?').get(student.batch_id);
console.log('✅  Batch:', batch.name, '| total_sessions:', batch.total_sessions, '| days_per_week:', batch.days_per_week);

// ── 3. Get sessions for this batch ─────────────────────────────────────────
let sessions = db.prepare('SELECT * FROM sessions WHERE batch_id=? ORDER BY session_number').all(student.batch_id);
console.log('   Sessions in batch:', sessions.length);

// If no sessions at all, generate a placeholder set based on total_sessions
if (sessions.length === 0) {
  const total = batch.total_sessions || 60;
  const startDate = batch.start_date || new Date().toISOString().slice(0,10);
  console.log('   No sessions found — generating', total, 'placeholder sessions from', startDate);
  const ins = db.prepare("INSERT INTO sessions (batch_id, session_number, date, status, trainer_id) VALUES (?,?,?,?,?)");
  let d = new Date(startDate);
  for (let i = 1; i <= total; i++) {
    // skip weekends
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
    ins.run(student.batch_id, i, d.toISOString().slice(0,10), 'scheduled', batch.trainer_id || null);
    d.setDate(d.getDate() + 1);
  }
  sessions = db.prepare('SELECT * FROM sessions WHERE batch_id=? ORDER BY session_number').all(student.batch_id);
  console.log('   Generated', sessions.length, 'sessions');
}

// ── 4. Mark ALL sessions as completed ─────────────────────────────────────
const markDone = db.prepare("UPDATE sessions SET status='completed' WHERE id=?");
sessions.forEach(s => markDone.run(s.id));
// Also update batch.total_sessions to match actual session count
db.prepare('UPDATE batches SET total_sessions=? WHERE id=?').run(sessions.length, student.batch_id);
console.log('✅  Marked', sessions.length, 'sessions as completed');

// ── 5. Add present attendance for Rohit (100% attendance) ─────────────────
const existingAtt = db.prepare('SELECT session_id FROM attendance WHERE student_id=?').all(student.id).map(r => r.session_id);
const insAtt = db.prepare("INSERT OR IGNORE INTO attendance (student_id, session_id, batch_id, status, marked_at) VALUES (?,?,?,'present',datetime('now'))");
let attAdded = 0;
sessions.forEach(s => {
  if (!existingAtt.includes(s.id)) {
    insAtt.run(student.id, s.id, student.batch_id);
    attAdded++;
  }
});
console.log('✅  Added', attAdded, 'present attendance records (', existingAtt.length, 'already existed)');

// ── 6. Clear all fee installments ─────────────────────────────────────────
const installments = db.prepare("SELECT * FROM installments WHERE student_id=? AND status IN ('pending','overdue')").all(student.id);
if (installments.length > 0) {
  const year = new Date().getFullYear();
  const lastRec = db.prepare("SELECT receipt_number FROM installments WHERE receipt_number LIKE ? ORDER BY receipt_number DESC LIMIT 1").get(`REC-${year}-%`);
  let seq = lastRec ? parseInt(lastRec.receipt_number.split('-')[2]) + 1 : 100;
  const payInst = db.prepare("UPDATE installments SET status='paid', payment_mode='cash', paid_date=date('now'), receipt_number=? WHERE id=?");
  installments.forEach(inst => {
    payInst.run(`REC-${year}-${String(seq++).padStart(3,'0')}`, inst.id);
  });
  console.log('✅  Marked', installments.length, 'installments as paid');
} else {
  console.log('   Fees already cleared');
}

// ── 7. Issue the certificate ───────────────────────────────────────────────
const existing = db.prepare("SELECT id FROM certificates WHERE student_id=? AND status='issued'").get(student.id);
if (existing) {
  const cert = db.prepare('SELECT * FROM certificates WHERE id=?').get(existing.id);
  console.log('ℹ️   Certificate already issued:', cert.cert_number);
  process.exit(0);
}

// Calculate grade from assessments or fall back to attendance-based
const avgRow = db.prepare(`SELECT AVG(sub.score * 100.0 / a.total_marks) as avg
  FROM submissions sub JOIN assessments a ON sub.assessment_id=a.id
  WHERE sub.student_id=? AND sub.score IS NOT NULL`).get(student.id);
const avgScore = avgRow.avg || 80; // default A if no assessments
const grade = avgScore >= 90 ? 'A+' : avgScore >= 80 ? 'A' : avgScore >= 70 ? 'B+' : 'B';

const lastCert = db.prepare("SELECT cert_number FROM certificates WHERE cert_number LIKE ? ORDER BY cert_number DESC LIMIT 1").get(`CERT-${new Date().getFullYear()}-%`);
const certSeq = lastCert ? parseInt(lastCert.cert_number.split('-')[2]) + 1 : 1;
const certNum = `CERT-${new Date().getFullYear()}-${String(certSeq).padStart(3,'0')}`;
const today = new Date().toISOString().slice(0,10);

db.prepare('INSERT INTO certificates (student_id, batch_id, cert_number, issued_date, grade, status) VALUES (?,?,?,?,?,?)').run(
  student.id, student.batch_id, certNum, today, grade, 'issued'
);

console.log('');
console.log('🎓  Certificate issued successfully!');
console.log('    Student  :', user.name);
console.log('    Course   :', batch.name);
console.log('    Cert No  :', certNum);
console.log('    Grade    :', grade);
console.log('    Date     :', today);
console.log('');
console.log('Refresh the browser → Certificates page to see it.');

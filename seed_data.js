// seed_data.js — direct DB seed (no API needed)
// Run: node seed_data.js  (server can be running or stopped)
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const os = require('os');
const fs = require('fs');

const DATA_DIR = process.env.ERP_DATA_DIR || path.join(os.homedir(), '.rooman-erp');
const DB_PATH = path.join(DATA_DIR, 'rooman.db');

console.log('Looking for DB at:', DB_PATH);
if (!fs.existsSync(DB_PATH)) {
  console.error('❌ DB not found! Start the server once first to create it, then run this script.');
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = OFF'); // disable FK so we can insert freely

// ── DIAGNOSTIC: show current state ─────────────────────────
const users    = db.prepare("SELECT id,name,email,role FROM users").all();
const batches  = db.prepare("SELECT * FROM batches").all();
const students = db.prepare("SELECT * FROM students").all();
const sessions = db.prepare("SELECT COUNT(*) as c FROM sessions").get();
const attendance = db.prepare("SELECT COUNT(*) as c FROM attendance").get();
const certs    = db.prepare("SELECT COUNT(*) as c FROM certificates").get();

console.log('\n── Current DB state ──────────────────────');
console.log('Users:', users.map(u=>`${u.name}(${u.role})`).join(', '));
console.log('Batches:', batches.length, '→', batches.map(b=>b.name).join(', '));
console.log('Students:', students.length);
console.log('Sessions:', sessions.c);
console.log('Attendance rows:', attendance.c);
console.log('Certificates:', certs.c);

const trainers = users.filter(u => u.role === 'trainer');

// ── If no batches or students, create minimal seed ──────────
if (batches.length === 0 || students.length === 0) {
  console.log('\n⚠️  No batches/students found. Creating base data first...');

  // Create a center
  db.prepare("INSERT OR IGNORE INTO centers (name,code,city,type) VALUES ('Rooman Bangalore','RMN-BLR','Bangalore','offline')").run();
  const center = db.prepare("SELECT id FROM centers LIMIT 1").get();

  // Create a course
  db.prepare("INSERT OR IGNORE INTO courses (name,duration_months,total_sessions,fee_amount,status) VALUES ('Python Full Stack',3,60,25000,'active')").run();
  const course = db.prepare("SELECT id FROM courses LIMIT 1").get();

  // Create trainer user if none
  if (trainers.length === 0) {
    const bcrypt = require('bcrypt');
    const hash = bcrypt.hashSync('trainer123', 10);
    db.prepare("INSERT OR IGNORE INTO users (name,email,password_hash,role) VALUES ('Ravi Kumar','ravi@rooman.net',?,'trainer')").run(hash);
    trainers.push(db.prepare("SELECT * FROM users WHERE email='ravi@rooman.net'").get());
  }

  // Create batch
  const today = new Date().toISOString().split('T')[0];
  db.prepare("INSERT OR IGNORE INTO batches (name,course_id,mode,room,start_date,trainer_id,center_id,total_sessions,status) VALUES ('Python Fullstack A',?,?,'Room 101',?,?,?,20,'active')").run(course.id, 'offline', today, trainers[0].id, center.id);

  // Create 5 student users + records
  const bcrypt = require('bcrypt');
  const sNames = ['Arjun Kumar','Priya Mehta','Ravi S','Sana K','Kiran V'];
  const batch = db.prepare("SELECT id FROM batches LIMIT 1").get();
  for (let i = 0; i < sNames.length; i++) {
    const email = 'student' + (i+1) + '@rooman.net';
    const hash = bcrypt.hashSync('student123', 10);
    db.prepare("INSERT OR IGNORE INTO users (name,email,password_hash,role) VALUES (?,?,?,'student')").run(sNames[i], email, hash);
    const user = db.prepare("SELECT id FROM users WHERE email=?").get(email);
    db.prepare("INSERT OR IGNORE INTO students (user_id,batch_id,center_id,phone,email,total_fee,admission_date,status) VALUES (?,?,?,?,?,25000,?,'active')").run(user.id, batch.id, center.id, '9876500' + i, email, today);
  }

  // Refresh
  batches.push(...db.prepare("SELECT * FROM batches").all().filter(b => !batches.find(x=>x.id===b.id)));
  students.push(...db.prepare("SELECT * FROM students").all().filter(s => !students.find(x=>x.id===s.id)));
  console.log('✅ Base data created');
}

// ── 1. Create sessions ───────────────────────────────────────
console.log('\n📅 Creating sessions...');
const existingSess = db.prepare('SELECT COUNT(*) as c FROM sessions').get().c;

const TOPICS = [
  'Introduction & Setup','Variables & Data Types','Control Flow','Functions',
  'OOP Concepts','Exception Handling','File I/O','Modules & Packages',
  'Database Connectivity','REST APIs','Web Framework Basics','Forms & Validation',
  'Authentication','Deployment','Testing','Performance',
  'Mini Project','Advanced OOP','Industry Practices','Final Review'
];
const SLOTS = [
  {start:'09:00',end:'10:00'},{start:'10:00',end:'11:00'},
  {start:'11:00',end:'12:00'},{start:'14:00',end:'15:00'}
];

const insertSess = db.prepare(`INSERT INTO sessions
  (batch_id,session_number,date,start_time,end_time,topic_covered,trainer_id,room,meet_link,status)
  VALUES (?,?,?,?,?,?,?,?,?,?)`);

// Track session ids per batch for attendance
const batchSessions = {}; // batchId -> [{id, status}]

for (let bi = 0; bi < batches.length; bi++) {
  const batch = batches[bi];
  const slot  = SLOTS[bi % SLOTS.length];
  const trainerId = batch.trainer_id || (trainers[0] && trainers[0].id);
  const room = 'Room ' + (bi + 1);
  const meet = batch.mode !== 'offline' ? 'https://meet.google.com/9' + batch.id + '00' + bi : null;

  batchSessions[batch.id] = [];

  // Check how many sessions already exist for this batch
  const existing = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=?").get(batch.id).c;
  const completedExisting = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(batch.id).c;
  if (existing >= 20) {
    console.log(`  ⏭  "${batch.name}": already has ${existing} sessions (${completedExisting} completed)`);
    const ids = db.prepare("SELECT id,status FROM sessions WHERE batch_id=?").all(batch.id);
    batchSessions[batch.id] = ids;
    // Always sync total_sessions to completed count so completion% = 100%
    if (completedExisting > 0) {
      db.prepare("UPDATE batches SET total_sessions=? WHERE id=?").run(completedExisting, batch.id);
      console.log(`  🔄 Updated total_sessions=${completedExisting} for "${batch.name}"`);
    }
    continue;
  }

  let sessNum = existing + 1;

  // 20 past completed sessions
  let daysBack = 28, pastDone = 0;
  while (pastDone < 20 && daysBack >= 1) {
    const day = new Date(); day.setDate(day.getDate() - daysBack); daysBack--;
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const dateS = day.toISOString().split('T')[0];
    const r = insertSess.run(batch.id, sessNum++, dateS, slot.start, slot.end,
      TOPICS[pastDone % TOPICS.length], trainerId, room, null, 'completed');
    batchSessions[batch.id].push({ id: r.lastInsertRowid, status: 'completed' });
    pastDone++;
  }

  // 7 upcoming scheduled sessions
  let dayOffset = 1, upCount = 0;
  while (upCount < 7) {
    const day = new Date(); day.setDate(day.getDate() + dayOffset); dayOffset++;
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const dateS = day.toISOString().split('T')[0];
    const r = insertSess.run(batch.id, sessNum++, dateS, slot.start, slot.end,
      'Advanced Topic ' + (upCount + 1), trainerId, null, meet || ('https://meet.google.com/batch' + batch.id), 'scheduled');
    batchSessions[batch.id].push({ id: r.lastInsertRowid, status: 'scheduled' });
    upCount++;
  }

  // Set batch.total_sessions = 20 (completed count, for eligibility = 100%)
  db.prepare("UPDATE batches SET total_sessions=20 WHERE id=?").run(batch.id);
  console.log(`  ✅ "${batch.name}": ${pastDone} past + 7 upcoming sessions`);
}

// ── 2. Mark attendance (per-student, handles new students added after first seed) ──
console.log('\n✅ Marking attendance...');
const insertAtt = db.prepare(`INSERT OR IGNORE INTO attendance
  (session_id,student_id,batch_id,status,mode) VALUES (?,?,?,?,?)`);

// Refresh students list in case new ones were added
const allStudents = db.prepare("SELECT * FROM students WHERE status='active'").all();

for (const batch of batches) {
  const batchStudents = allStudents.filter(s => s.batch_id === batch.id);
  if (!batchStudents.length) continue;

  // Get ALL completed sessions for this batch (not just ones created this run)
  const completedSessions = db.prepare("SELECT id FROM sessions WHERE batch_id=? AND status='completed'").all(batch.id);
  if (!completedSessions.length) continue;

  let newRows = 0;
  for (let si = 0; si < batchStudents.length; si++) {
    const stu = batchStudents[si];
    // Check how many attendance rows this student already has for this batch
    const existing = db.prepare("SELECT COUNT(*) as c FROM attendance WHERE student_id=? AND batch_id=?").get(stu.id, batch.id).c;
    if (existing >= completedSessions.length) continue; // already fully marked

    for (const sess of completedSessions) {
      const present = si < 2 || Math.random() > 0.12; // ~88% attendance
      const r = insertAtt.run(sess.id, stu.id, batch.id, present ? 'present' : 'absent', 'trainer');
      if (r.changes) newRows++;
    }
  }
  console.log(`  ✅ "${batch.name}": ${batchStudents.length} students × ${completedSessions.length} sessions (+${newRows} new rows)`);
}

// ── 3. Clear fees ────────────────────────────────────────────
console.log('\n💰 Clearing fees...');
const today = new Date().toISOString().split('T')[0];

// Create installments if none exist
for (const stu of students) {
  const existing = db.prepare("SELECT COUNT(*) as c FROM installments WHERE student_id=?").get(stu.id).c;
  if (existing === 0) {
    for (let i = 1; i <= 3; i++) {
      db.prepare(`INSERT INTO installments (student_id,installment_number,amount,due_date,paid_date,payment_mode,reference_number,receipt_number,status)
        VALUES (?,?,?,?,?,?,?,?,'paid')`).run(
        stu.id, i, (stu.total_fee || 25000) / 3,
        today, today, 'online', 'AUTO' + stu.id + '_' + i, 'RCP-' + stu.id + '-' + i
      );
    }
  } else {
    db.prepare("UPDATE installments SET status='paid', paid_date=? WHERE student_id=? AND status IN ('pending','overdue')").run(today, stu.id);
  }
}
const pendingLeft = db.prepare("SELECT COUNT(*) as c FROM installments WHERE status IN ('pending','overdue')").get().c;
console.log(`  ✅ Pending installments remaining: ${pendingLeft}`);

// ── 4. Issue certificates ────────────────────────────────────
console.log('\n🏆 Issuing certificates...');

function nextCertNumber() {
  const year = new Date().getFullYear();
  const last = db.prepare("SELECT cert_number FROM certificates WHERE cert_number LIKE ? ORDER BY cert_number DESC LIMIT 1")
    .get(`CERT-${year}-%`);
  const seq = last ? parseInt(last.cert_number.split('-')[2]) + 1 : 1;
  return `CERT-${year}-${String(seq).padStart(3,'0')}`;
}

const insertCert = db.prepare(`INSERT OR IGNORE INTO certificates
  (student_id,batch_id,cert_number,issued_date,grade,status) VALUES (?,?,?,?,?,?)`);

let certCount = 0;
for (const stu of students) {
  const alreadyIssued = db.prepare("SELECT id FROM certificates WHERE student_id=? AND status='issued'").get(stu.id);
  if (alreadyIssued) { console.log(`  ⏭  Student ${stu.id}: cert already issued`); continue; }

  const batch = batches.find(b => b.id === stu.batch_id);
  if (!batch) continue;

  const completedSess = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND status='completed'").get(stu.batch_id).c;
  const present = db.prepare("SELECT COUNT(*) as c FROM attendance WHERE student_id=? AND status='present'").get(stu.id).c;
  const feesDue = db.prepare("SELECT COUNT(*) as c FROM installments WHERE student_id=? AND status IN ('pending','overdue')").get(stu.id).c;
  const batchTotal = batch.total_sessions || 20;
  const attPct = completedSess > 0 ? Math.round((present / completedSess) * 100) : 0;
  const completion = batchTotal > 0 ? Math.round((completedSess / batchTotal) * 100) : 0;

  const name = (users.find(u => u.id === stu.user_id) || {}).name || 'Student';
  console.log(`  ${name}: att=${attPct}% comp=${completion}% fees_due=${feesDue}`);

  if (attPct >= 75 && feesDue === 0 && completion >= 100) {
    const grade = attPct >= 95 ? 'A+' : attPct >= 85 ? 'A' : attPct >= 75 ? 'B+' : 'B';
    const certNum = nextCertNumber();
    insertCert.run(stu.id, stu.batch_id, certNum, today, grade, 'issued');
    console.log(`  🏅 ISSUED: ${certNum} → ${name} (Grade ${grade})`);
    certCount++;
  } else {
    console.log(`  ⚠  Not eligible: att=${attPct}% comp=${completion}% fees=${feesDue}`);
  }
}

console.log(`\n✅ Done! ${certCount} certificates issued.`);
console.log('Restart server then refresh browser.');
db.close();

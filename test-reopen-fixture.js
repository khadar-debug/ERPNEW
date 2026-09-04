// ─────────────────────────────────────────────────────────────────────────────
// Test fixture for the module Reopen feature.
//
// Builds a self-contained set of batches in a SCRATCH database — never production
// — shaped so that every path through POST /batches/:id/modules/:moduleId/reopen
// can be clicked through in the real UI:
//
//   AF-TEST-001  Phase 1  completed, 3 cancelled classes  -> clean restore
//                Phase 2  completed, 0 cancelled classes  -> unfreeze only (Sahana's case)
//                Phase 3  completed, 2 cancelled classes  -> BLOCKED, day already taken
//                Phase 4  active, occupies Phase 3's old slot on those same days
//   AF-TEST-002  Phase 1  completed, certificate issued   -> Reopen shown DISABLED
//
// Refuses to run against anything but a database whose name contains "test", so it
// cannot be pointed at the live RDS by accident.
//
// Usage (from the repo root):
//   DB_HOST=127.0.0.1 DB_PORT=5433 DB_NAME=rooman_test \
//   DB_USER=startupvarsity DB_PASSWORD=startup-2026 DB_SSL=false \
//   node test-reopen-fixture.js
// ─────────────────────────────────────────────────────────────────────────────
process.chdir(__dirname);
const bcrypt = require('bcryptjs');
const db = require('./backend/db-adapter');

const TODAY = '2026-09-04';

// Working-day walker: the real scheduler skips weekends, so the fixture should too,
// otherwise dates land on Sundays and look wrong next to live data.
// `new Date('2026-07-06T00:00:00')` is midnight *local* time, and in IST (UTC+5:30)
// toISOString() then rolls back to the previous day — so the weekday test looked at
// Monday while the string emitted was Sunday. Format from the local fields instead.
function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function workdays(from, count) {
  const out = [];
  const d = new Date(from + 'T00:00:00');
  while (out.length < count) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) out.push(ymd(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

(async () => {
  const who = await db.prepare('SELECT current_database() d').get();
  if (!/test/i.test(who.d)) {
    console.error(`\nREFUSING TO RUN: database is "${who.d}", which is not a test database.`);
    console.error('This fixture writes dozens of rows. Point DB_NAME at a scratch database.\n');
    process.exit(1);
  }
  console.log('Seeding fixture into: ' + who.d + '\n');

  // The production database has these three columns on batch_module_trainers, but
  // initDb's ALTER statements for them sit ABOVE the CREATE TABLE in the migrations
  // array, so on a brand-new database they run before the table exists, fail, and are
  // swallowed by the catch. Add them here so the fixture works; the ordering itself is
  // a separate pre-existing bug worth fixing in database.js.
  for (const c of ['time_slot TEXT', 'room TEXT', 'mode TEXT']) {
    try { await db.exec('ALTER TABLE batch_module_trainers ADD COLUMN IF NOT EXISTS ' + c); } catch (e) {}
  }

  // Idempotent: wipe anything a previous run of this fixture left behind, matched by
  // the TEST- naming, so it can be re-run to get back to a known state.
  const old = await db.prepare("SELECT id FROM batches WHERE name LIKE 'AF-TEST-%'").all();
  for (const b of old) {
    await db.prepare('DELETE FROM attendance WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM sessions WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM batch_module_history WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM batch_module_trainers WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM batch_modules WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM certificates WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM enrollments WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM students WHERE batch_id=?').run(b.id);
    await db.prepare('DELETE FROM batches WHERE id=?').run(b.id);
  }
  if (old.length) console.log('cleared ' + old.length + ' previous fixture batch(es)\n');

  // ── Centre, course, syllabus ────────────────────────────────────────────────
  let center = await db.prepare("SELECT id FROM centers WHERE code='TSTC'").get();
  if (!center) {
    const r = await db.prepare("INSERT INTO centers (name, code, city, state, type, tier) VALUES ('Test Centre','TSTC','Bengaluru','Karnataka','owned','A')").run();
    center = { id: r.lastInsertRowid };
  }
  let course = await db.prepare("SELECT id FROM courses WHERE code='AFT'").get();
  if (!course) {
    const r = await db.prepare("INSERT INTO courses (name, code, duration_months, total_sessions, fee_amount, status) VALUES ('AI Foundation (TEST)','AFT',4,45,60000,'active')").run();
    course = { id: r.lastInsertRowid };
  }
  // master_module_id stays NULL on purpose: it is what triggers the trainer
  // qualification check, and this fixture is about reopen, not about qualifications.
  const MODULES = [
    { n: 1, title: 'Phase 1 — AI-OPS (TEST)',  sessions: 16, hrs: 2 },
    { n: 2, title: 'Phase 2 — Data (TEST)',    sessions: 10, hrs: 2 },
    { n: 3, title: 'Phase 3 — SysOps (TEST)',  sessions: 11, hrs: 2 },
    { n: 4, title: 'Phase 4 — Cloud (TEST)',   sessions: 8,  hrs: 2 },
  ];
  const modIds = {};
  for (const m of MODULES) {
    let row = await db.prepare('SELECT id FROM syllabus_modules WHERE course_id=? AND title=?').get(course.id, m.title);
    if (!row) {
      const r = await db.prepare(`INSERT INTO syllabus_modules (course_id, module_number, title, total_topics, no_of_sessions, hours_per_session)
        VALUES (?,?,?,?,?,?)`).run(course.id, m.n, m.title, 5, m.sessions, m.hrs);
      row = { id: r.lastInsertRowid };
    }
    modIds[m.n] = row.id;
  }

  // ── Trainers ────────────────────────────────────────────────────────────────
  const trainerIds = {};
  for (const t of [
    { name: 'Preethi (TEST)', email: 'preethi.test@rooman.net', code: 'TTR1' },
    { name: 'Masood (TEST)',  email: 'masood.test@rooman.net',  code: 'TTR2' },
  ]) {
    let u = await db.prepare('SELECT id FROM users WHERE email=?').get(t.email);
    if (!u) {
      const r = await db.prepare("INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,'trainer')")
        .run(t.name, t.email, bcrypt.hashSync('Trainer@123', 10));
      u = { id: r.lastInsertRowid };
    }
    let tr = await db.prepare('SELECT id FROM trainers WHERE user_id=?').get(u.id);
    if (!tr) {
      const r = await db.prepare("INSERT INTO trainers (trainer_code, user_id, expertise, center_id, status) VALUES (?,?,?,?,'active')")
        .run(t.code, u.id, 'AI / Cloud', center.id);
      tr = { id: r.lastInsertRowid };
    }
    trainerIds[t.code] = tr.id;
  }

  // ── Students ────────────────────────────────────────────────────────────────
  async function makeStudent(name, email, code, batchId) {
    let u = await db.prepare('SELECT id FROM users WHERE email=?').get(email);
    if (!u) {
      const r = await db.prepare("INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,'student')")
        .run(name, email, bcrypt.hashSync('Student@123', 10));
      u = { id: r.lastInsertRowid };
    }
    const r = await db.prepare(`INSERT INTO students (student_code, user_id, batch_id, center_id, email, total_fee, admission_date, status)
      VALUES (?,?,?,?,?,?,?,'active')`).run(code, u.id, batchId, center.id, email, 60000, '2026-07-01');
    const sid = r.lastInsertRowid;
    await db.prepare("INSERT INTO enrollments (student_id, batch_id, status, enrolled_date) VALUES (?,?,'active','2026-07-01')").run(sid, batchId);
    return sid;
  }

  // ── Batch builder ───────────────────────────────────────────────────────────
  // spec: [{ moduleNo, slot, completed, done, cancelled, scheduled, firstDate, trainer }]
  async function buildBatch(name, code, spec, studentSpecs) {
    const allDates = [];
    const r = await db.prepare(`INSERT INTO batches
      (name, batch_code, course_id, mode, room, start_date, end_date, center_id, total_sessions, status, time_slot, hours_per_day, days_per_week, schedule_mode)
      VALUES (?,?,?,'offline','Room 101',?,?,?,?,'active','10:00-12:00',2,5,'sequential')`)
      .run(name, code, course.id, '2026-07-06', TODAY, center.id,
        spec.reduce((a, s) => a + s.done + s.cancelled + s.scheduled, 0));
    const batchId = r.lastInsertRowid;

    const studentIds = [];
    for (const s of studentSpecs) studentIds.push(await makeStudent(s.name, s.email, s.code, batchId));

    let seq = 1;
    for (const s of spec) {
      const moduleId = modIds[s.moduleNo];
      const trainerId = trainerIds[s.trainer];
      const bmr = await db.prepare(`INSERT INTO batch_modules
        (batch_id, module_id, status, actual_end_date, batch_module_uid, module_name_snap, start_date, sequence_order)
        VALUES (?,?,?,?,?,?,?,?)`)
        .run(batchId, moduleId, s.completed ? 'completed' : 'active', s.completed ? '2026-08-27' : null,
          code + '-M' + s.moduleNo, MODULES[s.moduleNo - 1].title, s.firstDate, s.moduleNo);
      const bmId = bmr.lastInsertRowid;
      await db.prepare('INSERT INTO batch_module_trainers (batch_id, trainer_id, module_id, time_slot, room, mode) VALUES (?,?,?,?,?,?)')
        .run(batchId, trainerId, moduleId, s.slot, 'Room 101', 'offline');

      const [st, en] = s.slot.split('-');
      const dates = workdays(s.firstDate, s.done + s.cancelled + s.scheduled);
      let i = 0;
      const mkSession = async (date, status) => {
        const sr = await db.prepare(`INSERT INTO sessions
          (batch_id, session_number, date, start_time, end_time, status, trainer_id, module_id, batch_module_id, room, planned_topic)
          VALUES (?,?,?,?,?,?,?,?,?,'Room 101',?)`)
          .run(batchId, seq++, date, st, en, status, trainerId, moduleId, bmId,
            MODULES[s.moduleNo - 1].title + ' — class ' + i);
        allDates.push(date);
        return sr.lastInsertRowid;
      };
      // Conducted classes carry attendance, which is what makes them untouchable.
      for (let k = 0; k < s.done; k++) {
        const sid = await mkSession(dates[i++], 'completed');
        for (const stu of studentIds) {
          await db.prepare(`INSERT INTO attendance (session_id, student_id, batch_id, status, mode, marked_at)
            VALUES (?,?,?,?, 'offline', ?)`).run(sid, stu, batchId, k % 7 === 3 ? 'absent' : 'present', dates[i - 1] + ' 10:05:00');
        }
      }
      // Exactly what completion leaves behind: cancelled, no attendance.
      for (let k = 0; k < s.cancelled; k++) await mkSession(dates[i++], 'cancelled');
      for (let k = 0; k < s.scheduled; k++) await mkSession(dates[i++], 'scheduled');

      const live = await db.prepare(`SELECT MIN(date) a, MAX(date) b FROM sessions
        WHERE batch_id=? AND module_id=? AND status NOT IN ('cancelled','suspended')`).get(batchId, moduleId);
      await db.prepare('UPDATE batch_modules SET start_date=?, end_date=? WHERE id=?').run(live.a, live.b, bmId);
    }
    // Batch end date = the latest class it still intends to hold, exactly as the
    // complete endpoint computes it — so the fixture starts off internally consistent.
    const last = await db.prepare("SELECT MAX(date) d FROM sessions WHERE batch_id=? AND status <> 'cancelled'").get(batchId);
    await db.prepare('UPDATE batches SET end_date=? WHERE id=?').run(last.d, batchId);
    return { batchId, studentIds };
  }

  // ── AF-TEST-001 — the four scenarios ────────────────────────────────────────
  // Phase 3 finished early and freed 10:00-12:00; Phase 4 was then scheduled straight
  // into it, landing on the very days Phase 3's cancelled classes still hold. That is
  // what the clash guard has to catch.
  //
  // The phases run back-to-back in ONE slot, so each firstDate must fall after the
  // previous phase's last workday or the phases collide with each other and Phase 1's
  // restore gets refused for the wrong reason. Counting workdays from 2026-07-06 (Mon):
  //   Phase 1  16 classes -> Jul 6 .. Jul 27   (13 conducted Jul 6-22, cancelled Jul 23/24/27)
  //   Phase 2  10 classes -> Jul 28 .. Aug 10
  //   Phase 3  11 classes -> Aug 11 .. Aug 25  (9 conducted Aug 11-21, cancelled Aug 24/25)
  //   Phase 4   8 classes -> Aug 24 .. Sep 2   -- deliberately overlaps Aug 24/25
  const A = await buildBatch('AF-TEST-001', 'AFT-T001', [
    { moduleNo: 1, slot: '10:00-12:00', completed: true,  done: 13, cancelled: 3, scheduled: 0, firstDate: '2026-07-06', trainer: 'TTR1' },
    { moduleNo: 2, slot: '10:00-12:00', completed: true,  done: 10, cancelled: 0, scheduled: 0, firstDate: '2026-07-28', trainer: 'TTR1' },
    { moduleNo: 3, slot: '10:00-12:00', completed: true,  done: 9,  cancelled: 2, scheduled: 0, firstDate: '2026-08-11', trainer: 'TTR2' },
    { moduleNo: 4, slot: '10:00-12:00', completed: false, done: 0,  cancelled: 0, scheduled: 8, firstDate: '2026-08-24', trainer: 'TTR2' },
  ], [
    { name: 'Test Student One',   email: 'stu1.test@rooman.net', code: 'TST001' },
    { name: 'Test Student Two',   email: 'stu2.test@rooman.net', code: 'TST002' },
    { name: 'Test Student Three', email: 'stu3.test@rooman.net', code: 'TST003' },
  ]);

  // ── AF-TEST-002 — certificate already issued ────────────────────────────────
  const B = await buildBatch('AF-TEST-002', 'AFT-T002', [
    { moduleNo: 1, slot: '14:00-16:00', completed: true, done: 16, cancelled: 2, scheduled: 0, firstDate: '2026-06-01', trainer: 'TTR1' },
    { moduleNo: 2, slot: '14:00-16:00', completed: true, done: 10, cancelled: 0, scheduled: 0, firstDate: '2026-06-25', trainer: 'TTR1' },
  ], [
    { name: 'Test Graduate', email: 'grad.test@rooman.net', code: 'TST100' },
  ]);
  await db.prepare(`INSERT INTO certificates (student_id, batch_id, cert_number, issued_date, grade, status)
    VALUES (?,?,?,?, 'A', 'issued')`).run(B.studentIds[0], B.batchId, 'TEST-CERT-0001', '2026-08-28');

  // ── Report what was built and what to expect ────────────────────────────────
  console.log('Login: admin@rooman.net / Admin@123\n');
  for (const { id, label } of [{ id: A.batchId, label: 'AF-TEST-001' }, { id: B.batchId, label: 'AF-TEST-002' }]) {
    const b = await db.prepare('SELECT name, start_date, end_date FROM batches WHERE id=?').get(id);
    console.log(`${label}  (batch id ${id})  ${b.start_date} → ${b.end_date}`);
    const rows = await db.prepare(`SELECT sm.title, bm.status, bm.actual_end_date,
        (SELECT COUNT(*) FROM sessions s WHERE s.batch_id=bm.batch_id AND s.module_id=bm.module_id AND s.status='completed') done,
        (SELECT COUNT(*) FROM sessions s WHERE s.batch_id=bm.batch_id AND s.module_id=bm.module_id AND s.status='cancelled') cancelled,
        (SELECT COUNT(*) FROM sessions s WHERE s.batch_id=bm.batch_id AND s.module_id=bm.module_id AND s.status='scheduled') scheduled,
        (SELECT MIN(s.date) FROM sessions s WHERE s.batch_id=bm.batch_id AND s.module_id=bm.module_id AND s.status='cancelled') first_cancelled
      FROM batch_modules bm JOIN syllabus_modules sm ON sm.id=bm.module_id
      WHERE bm.batch_id=? ORDER BY bm.sequence_order`).all(id);
    for (const r of rows) {
      console.log(`   ${r.status.padEnd(9)} ${r.title.padEnd(26)} conducted=${r.done} cancelled=${r.cancelled} scheduled=${r.scheduled}`
        + (r.first_cancelled ? `  (first cancelled ${r.first_cancelled})` : ''));
    }
    const certs = await db.prepare("SELECT COUNT(*) c FROM certificates WHERE batch_id=? AND status='issued'").get(id);
    if (Number(certs.c)) console.log(`   ${certs.c} certificate(s) issued -> Reopen will be shown DISABLED on this batch`);
    console.log('');
  }
  console.log('Expected results when you press Reopen:');
  console.log('  AF-TEST-001 / Phase 1  ->  succeeds, 3 classes restored, batch end date unchanged (they are in July)');
  console.log('  AF-TEST-001 / Phase 2  ->  succeeds, nothing restored, card simply unfreezes  [Sahana\'s case]');
  console.log('  AF-TEST-001 / Phase 3  ->  REFUSED, its old days are now Phase 4 classes in the same slot');
  console.log('  AF-TEST-002 / Phase 1  ->  button DISABLED, hover it to read the certificate reason');
  console.log('');
  process.exit(0);
})().catch(e => { console.error('\nFIXTURE FAILED: ' + e.message); console.error(e.stack); process.exit(1); });

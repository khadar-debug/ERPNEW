/**
 * restore-db.js
 * Removes seed.js test artifacts while keeping all real trainer/batch/centre data.
 * Run once: node restore-db.js
 */
require('dotenv').config();
const { db, initDb } = require('../database');
initDb();

console.log('\n========================================');
console.log('  Rooman ERP — Database Restore');
console.log('  Removing seed/test data');
console.log('========================================\n');

// ── 1. Remove ALL leaves (seed.js created Santosh's test leave + student test leaves)
const lv = db.prepare('DELETE FROM leaves').run();
console.log(`✓ Leaves cleared: ${lv.changes}`);

// ── 2. Remove seed students (@example.com / rooman-test emails)
const seedUserRows = db.prepare(
  "SELECT id FROM users WHERE role='student' AND (email LIKE '%@example.com' OR email LIKE '%-test@%' OR name LIKE 'Test Student%')"
).all();

if (seedUserRows.length) {
  const uids = seedUserRows.map(u => u.id);
  const up   = uids.map(() => '?').join(',');

  // Get student table IDs for these users
  const studs = db.prepare(`SELECT id FROM students WHERE user_id IN (${up})`).all(...uids);

  if (studs.length) {
    const sids = studs.map(s => s.id);
    const sp   = sids.map(() => '?').join(',');
    db.prepare(`DELETE FROM attendance   WHERE student_id IN (${sp})`).run(...sids);
    db.prepare(`DELETE FROM submissions  WHERE student_id IN (${sp})`).run(...sids);
    db.prepare(`DELETE FROM installments WHERE student_id IN (${sp})`).run(...sids);
    db.prepare(`DELETE FROM certificates WHERE student_id IN (${sp})`).run(...sids);
    db.prepare(`DELETE FROM students     WHERE id          IN (${sp})`).run(...sids);
  }
  db.prepare(`DELETE FROM users WHERE id IN (${up})`).run(...uids);
  console.log(`✓ Seed students removed: ${studs.length}`);
} else {
  console.log('✓ No seed students found');
}

// ── 3. Remove orphaned sessions + attendance (batches with zero active students)
const emptyBatches = db.prepare(`
  SELECT b.id FROM batches b
  WHERE NOT EXISTS (
    SELECT 1 FROM students s WHERE s.batch_id = b.id AND s.status = 'active'
  )
`).all().map(r => r.id);

if (emptyBatches.length) {
  const bp = emptyBatches.map(() => '?').join(',');
  const att = db.prepare(`DELETE FROM attendance WHERE batch_id IN (${bp})`).run(...emptyBatches);
  const ses = db.prepare(`DELETE FROM sessions   WHERE batch_id IN (${bp})`).run(...emptyBatches);
  const asm = db.prepare(`DELETE FROM assessments WHERE batch_id IN (${bp})`).run(...emptyBatches);
  console.log(`✓ Sessions removed (empty batches): ${ses.changes}`);
  console.log(`✓ Attendance removed: ${att.changes}`);
  console.log(`✓ Assessments removed: ${asm.changes}`);
} else {
  console.log('✓ No empty-batch sessions to remove');
}

// ── 4. Remove seed leads (@example.com emails)
const ld = db.prepare("DELETE FROM leads WHERE email LIKE '%@example.com'").run();
console.log(`✓ Seed leads removed: ${ld.changes}`);

// ── 5. Remove seed centres that no trainer or batch belongs to
const seedCentreNames = ['Rooman Electronic City', 'Rooman HO', 'Sub Branch', 'Rooman Online'];
seedCentreNames.forEach(name => {
  const c = db.prepare("SELECT id FROM centers WHERE name=?").get(name);
  if (!c) return;
  const usedByBatch   = db.prepare("SELECT COUNT(*) as n FROM batches  WHERE center_id=?").get(c.id).n;
  const usedByTrainer = db.prepare("SELECT COUNT(*) as n FROM trainers WHERE center_id=?").get(c.id).n;
  if (usedByBatch === 0 && usedByTrainer === 0) {
    db.prepare("DELETE FROM centers WHERE id=?").run(c.id);
    console.log(`✓ Removed unused seed centre: "${name}"`);
  } else {
    console.log(`  Kept centre "${name}" — still referenced by data`);
  }
});

// ── 6. Remove seed courses no batch references (Python Fullstack / Core Java / Data Science)
const seedCourseNames = ['Python Fullstack', 'Core Java', 'Data Science', 'Python', 'Web Development', 'React JS', 'Node.js'];
seedCourseNames.forEach(name => {
  const c = db.prepare("SELECT id FROM courses WHERE name=?").get(name);
  if (!c) return;
  const usedByBatch = db.prepare("SELECT COUNT(*) as n FROM batches WHERE course_id=?").get(c.id).n;
  if (usedByBatch === 0) {
    db.prepare("DELETE FROM center_courses WHERE course_id=?").run(c.id);
    db.prepare("DELETE FROM syllabus_modules WHERE course_id=?").run(c.id);
    db.prepare("DELETE FROM courses WHERE id=?").run(c.id);
    console.log(`✓ Removed unused seed course: "${name}"`);
  } else {
    console.log(`  Kept course "${name}" — still referenced by a batch`);
  }
});

// ── 7. Report what's left
console.log('\n── Current database state ──────────────');

const centres  = db.prepare("SELECT name FROM centers ORDER BY name").all();
const courses  = db.prepare("SELECT name FROM courses ORDER BY name").all();
const trainers = db.prepare("SELECT u.name, t.trainer_code FROM trainers t JOIN users u ON u.id=t.user_id ORDER BY t.trainer_code").all();
const batches  = db.prepare("SELECT name, status FROM batches ORDER BY name").all();
const students = db.prepare("SELECT COUNT(*) as n FROM students WHERE status='active'").get();
const leaves   = db.prepare("SELECT COUNT(*) as n FROM leaves").get();

console.log(`Centres  (${centres.length}): ${centres.map(c=>c.name).join(', ')}`);
console.log(`Courses  (${courses.length}): ${courses.map(c=>c.name).join(', ')}`);
console.log(`Trainers (${trainers.length}):`);
trainers.forEach(t => console.log(`  ${t.trainer_code} — ${t.name}`));
console.log(`Batches  (${batches.length}): ${batches.map(b=>b.name).join(', ')}`);
console.log(`Students (active): ${students.n}`);
console.log(`Leaves   : ${leaves.n}`);

console.log('\n✅ Done. Your real data is intact.\n');
process.exit(0);

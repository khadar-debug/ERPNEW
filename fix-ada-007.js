// fix-ada-007.js — Fix ADA-2026-007 total_sessions and regenerate schedule
// Run: node fix-ada-007.js

const { db } = require('./database');

const batch = db.prepare("SELECT * FROM batches WHERE name='ADA-2026-007'").get();
if (!batch) { console.error('Batch ADA-2026-007 not found'); process.exit(1); }

console.log(`Found: ${batch.name} | current total_sessions=${batch.total_sessions} | ${batch.start_date} → ${batch.end_date}`);

// Count how many working days fit in the date range (Mon–Fri, excluding holidays)
const holidays = db.prepare('SELECT date FROM holidays').all().map(r => r.date);
const daysPerWeek = batch.days_per_week || 5;
const dowMap = { 1:[1], 2:[1,4], 3:[1,3,5], 4:[1,2,4,5], 5:[1,2,3,4,5] };
const targetDows = dowMap[Math.min(daysPerWeek, 5)] || [1,2,3,4,5];

let d = new Date(batch.start_date);
const endDate = new Date(batch.end_date);
let expectedSessions = 0;
while (d <= endDate) {
  const dow = d.getDay();
  const ds = d.toISOString().slice(0, 10);
  if (targetDows.includes(dow) && !holidays.includes(ds)) expectedSessions++;
  d.setDate(d.getDate() + 1);
}
console.log(`Expected sessions based on date range: ${expectedSessions}`);

// Step 1: Update total_sessions on the batch
db.prepare("UPDATE batches SET total_sessions=? WHERE name='ADA-2026-007'").run(expectedSessions);
console.log(`✓ Updated total_sessions to ${expectedSessions}`);

// Step 2: Delete existing attendance + sessions
db.prepare('DELETE FROM attendance WHERE session_id IN (SELECT id FROM sessions WHERE batch_id=?)').run(batch.id);
db.prepare('DELETE FROM sessions WHERE batch_id=?').run(batch.id);
console.log('✓ Cleared old sessions');

// Step 3: Regenerate sessions
const insert = db.prepare('INSERT INTO sessions (batch_id, session_number, date, status, trainer_id) VALUES (?,?,?,?,?)');
d = new Date(batch.start_date);
let sn = 1, created = 0;
while (sn <= expectedSessions && d <= endDate && created < 600) {
  const dow = d.getDay();
  const ds = d.toISOString().slice(0, 10);
  if (targetDows.includes(dow) && !holidays.includes(ds)) {
    insert.run(batch.id, sn++, ds, 'scheduled', batch.trainer_id || null);
    created++;
  }
  d.setDate(d.getDate() + 1);
}
console.log(`✓ Created ${created} sessions`);

// Step 4: Assign planned topics from syllabus
try {
  const course = db.prepare('SELECT id FROM courses WHERE id=?').get(batch.course_id);
  if (course) {
    const modules = db.prepare('SELECT id FROM syllabus_modules WHERE course_id=? ORDER BY module_number, id').all(course.id);
    const topicRows = [];
    modules.forEach(m => {
      db.prepare('SELECT title FROM syllabus_topics WHERE module_id=? ORDER BY topic_number, id').all(m.id)
        .forEach(t => topicRows.push(t.title));
    });
    if (topicRows.length > 0) {
      const sessions = db.prepare('SELECT id FROM sessions WHERE batch_id=? ORDER BY session_number ASC').all(batch.id);
      const tps = Math.max(1, Math.round(topicRows.length / sessions.length));
      const setTopic = db.prepare('UPDATE sessions SET planned_topic=? WHERE id=?');
      sessions.forEach((sess, idx) => {
        const slice = topicRows.slice(idx * tps, idx * tps + tps);
        if (slice.length) setTopic.run(slice.join(' | '), sess.id);
      });
      console.log(`✓ Assigned planned topics (${topicRows.length} topics across ${sessions.length} sessions)`);
    }
  }
} catch(e) { console.warn('Topic assignment skipped:', e.message); }

console.log(`\nDone! ADA-2026-007 now has ${created} sessions (total_sessions=${expectedSessions})`);

// trim-ada-007.js — Remove extra sessions beyond session 40 for ADA-2026-007
// Run: node trim-ada-007.js

const { db } = require('./database');

const batch = db.prepare("SELECT * FROM batches WHERE name='ADA-2026-007'").get();
if (!batch) { console.error('Batch ADA-2026-007 not found'); process.exit(1); }

const allSessions = db.prepare('SELECT id, session_number, date, planned_topic FROM sessions WHERE batch_id=? ORDER BY session_number').all(batch.id);
console.log(`Total sessions found: ${allSessions.length}`);

const keep = 40;
const toDelete = allSessions.filter(s => s.session_number > keep);

if (toDelete.length === 0) {
  console.log('Nothing to delete — already at or below 40 sessions.');
  process.exit(0);
}

console.log(`Sessions to delete:`);
toDelete.forEach(s => console.log(`  #${s.session_number} — ${s.date} — ${s.planned_topic || '--'}`));

// Delete attendance for these sessions first (FK constraint)
const ids = toDelete.map(s => s.id);
db.prepare(`DELETE FROM attendance WHERE session_id IN (${ids.map(()=>'?').join(',')})`).run(...ids);
db.prepare(`DELETE FROM sessions WHERE id IN (${ids.map(()=>'?').join(',')})`).run(...ids);
console.log(`\n✓ Deleted ${toDelete.length} sessions`);

// Update total_sessions on batch
db.prepare("UPDATE batches SET total_sessions=? WHERE id=?").run(keep, batch.id);
console.log(`✓ Updated total_sessions to ${keep}`);

const remaining = db.prepare('SELECT COUNT(*) as c FROM sessions WHERE batch_id=?').get(batch.id).c;
console.log(`\nADA-2026-007 now has ${remaining} sessions (total_sessions=${keep})`);

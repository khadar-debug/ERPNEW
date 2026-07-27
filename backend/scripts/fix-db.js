/**
 * fix-db.js — patch the live database without wiping it.
 * Run with: node fix-db.js
 *
 * Does:
 * 1. Adds time_slot to existing batches (so Batch Schedule grid shows occupied cells)
 * 2. Renames Ravi Kumar → Santosh Kumar (email: santosh@rooman.net)
 * 3. Converts Ravi/Santosh's pending leave → approved, covering today, with substitutes
 */

const { db, initDb } = require('../database');
initDb();

console.log('\n=== Rooman ERP — DB Patch ===\n');

// ── 1. Add time_slots to batches that are missing them ────────────────────────
const slotMap = {
  'Python Fullstack A': '09:00-11:00',
  'Python Fullstack B': '11:00-13:00',
  'Data Science B':     '14:00-16:00',
  'Core Java A':        '09:00-11:00',
  'Core Java B':        '13:00-15:00',
  'Core Java C':        '15:00-17:00',
};

let slotsFixed = 0;
Object.entries(slotMap).forEach(([name, slot]) => {
  const r = db.prepare("UPDATE batches SET time_slot=?, hours_per_day=2 WHERE name=? AND (time_slot IS NULL OR time_slot='')").run(slot, name);
  if (r.changes) { console.log(`  ✓ Set time_slot for "${name}" → ${slot}`); slotsFixed++; }
});
if (!slotsFixed) console.log('  (all batches already have time_slots)');

// ── 2. Rename Ravi → Santosh ──────────────────────────────────────────────────
const ravi = db.prepare("SELECT id FROM users WHERE email='ravi@rooman.net'").get();
if (ravi) {
  db.prepare("UPDATE users SET name='Santosh Kumar', email='santosh@rooman.net' WHERE id=?").run(ravi.id);
  console.log('\n  ✓ Renamed Ravi Kumar → Santosh Kumar (santosh@rooman.net)');
} else {
  const santosh = db.prepare("SELECT id FROM users WHERE email='santosh@rooman.net'").get();
  console.log(santosh ? '\n  (Santosh already exists — skipping rename)' : '\n  ⚠ Ravi not found and Santosh not found — add trainer via UI');
}

// ── 3. Santosh's leave: approved, covering today, with substitutes ────────────
const today = new Date().toISOString().slice(0, 10);
const santoshUser = db.prepare("SELECT id FROM users WHERE email='santosh@rooman.net'").get();
const priyaTrainer = db.prepare("SELECT t.id FROM trainers t JOIN users u ON t.user_id=u.id WHERE u.email='priya@rooman.net'").get();
const anilTrainer  = db.prepare("SELECT t.id FROM trainers t JOIN users u ON t.user_id=u.id WHERE u.email='anil@rooman.net'").get();

if (santoshUser) {
  // Check for existing leave covering today
  const existingLeave = db.prepare(
    "SELECT id FROM leaves WHERE applicant_id=? AND start_date<=? AND end_date>=?"
  ).get(santoshUser.id, today, today);

  const offSubId  = priyaTrainer?.id || null;
  const onSubId   = anilTrainer?.id  || null;

  if (existingLeave) {
    db.prepare(
      "UPDATE leaves SET status='approved', substitute_trainer_id=?, substitute_trainer_id_online=?, updated_at=datetime('now') WHERE id=?"
    ).run(offSubId, onSubId, existingLeave.id);
    console.log(`\n  ✓ Approved existing leave (id=${existingLeave.id}) covering today`);
  } else {
    // Delete any old pending leave and insert a fresh approved one
    db.prepare("DELETE FROM leaves WHERE applicant_id=? AND status='pending' AND applicant_type='trainer'").run(santoshUser.id);
    const r = db.prepare(
      "INSERT INTO leaves (applicant_id,applicant_type,leave_type,start_date,end_date,reason,status,substitute_trainer_id,substitute_trainer_id_online) VALUES (?,?,?,?,?,?,?,?,?)"
    ).run(santoshUser.id, 'trainer', 'long', '2026-06-27', '2026-07-03', 'Family emergency', 'approved', offSubId, onSubId);
    console.log(`\n  ✓ Created approved leave for Santosh (id=${r.lastInsertRowid}) — ${offSubId ? 'Priya' : 'no'} offline sub, ${onSubId ? 'Anil' : 'no'} online sub`);
  }
} else {
  console.log('\n  ⚠ Santosh not found — no leave changes made');
}

console.log('\n=== Done. Now run: node server.js ===\n');

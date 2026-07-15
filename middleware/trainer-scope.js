const { db } = require('../database');

// Resolve the logged-in trainer's scope: their trainer id, expertise (course names),
// and every batch they are attached to — either as the batch-level trainer or via
// a module-level assignment in batch_module_trainers.
async function trainerScope(userId) {
  const t = await db.prepare('SELECT id, expertise FROM trainers WHERE user_id=?').get(userId);
  if (!t) return null;
  const rows = await db.prepare(`SELECT b.id FROM batches b
    WHERE b.trainer_id=? OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id=b.id AND bmt.trainer_id=?)`).all(t.id, t.id);
  return { trainerId: t.id, expertise: t.expertise || '', batchIds: rows.map(r => Number(r.id)) };
}

// Safe SQL IN-list from integer ids (returns '-1' so "IN (-1)" matches nothing when empty)
function inClause(ids) {
  const nums = (ids || []).map(Number).filter(n => Number.isInteger(n));
  return nums.length ? nums.join(',') : '-1';
}

module.exports = { trainerScope, inClause };

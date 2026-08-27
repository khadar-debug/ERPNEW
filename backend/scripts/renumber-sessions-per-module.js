// One-off backfill: suspendAndShift() used to renumber a batch's live sessions
// with one global #1..#N sequence across the whole batch. It now restarts the
// count at #1 within each batch_module_id (so two modules running in parallel
// each have their own numbering) — but that only takes effect the next time
// suspendAndShift touches a batch. This script applies the new grouping to
// every batch once, up front, so numbering is consistent from day one instead
// of drifting per-batch as each one happens to get touched.
//
// Idempotent — safe to re-run; a batch already numbered per-module is left
// exactly as it is (session_number values are re-derived, not incremented).
//
// Run: cd backend && DOTENV_CONFIG_PATH=$HOME/shana-erp/.env node -r dotenv/config scripts/renumber-sessions-per-module.js
const { db, ready } = require('../database');
const { renumberLiveSessions } = require('../routes/sessions');

(async () => {
  await ready;
  const batches = await db.prepare('SELECT id, name FROM batches ORDER BY id').all();
  console.log('batches to renumber:', batches.length);
  let done = 0;
  for (const b of batches) {
    const n = await renumberLiveSessions(b.id);
    done++;
    if (n > 0 && done % 50 === 0) console.log('...', done, '/', batches.length);
  }
  console.log('renumbered:', done, 'batches');
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });

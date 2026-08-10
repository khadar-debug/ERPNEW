// One-off backfill: give the 1,200-odd PRE-overhaul audit rows the same
// entity_label + summary the new middleware writes, so the whole log reads
// in plain language, not just entries created after 2026-08-07.
//
// The old middleware stored segment[1] of the URL as resource_id, which for
// nested routes is a WORD ('installments', 'invoice', 'code-checkin') while
// the real record id was thrown away. Rules used here, best-effort:
//   • numeric / INV- / REC- resource_id → real id: look up label, build summary
//   • word resource_id → it was the sub-path: move it to sub_action, id unknown
//   • a few heuristics recover the actual operation from the stored body
//     (payment_mode ⇒ a payment, code ⇒ a check-in, reason ⇒ a cancellation)
// Only rows with summary IS NULL are touched — never a row the new middleware wrote.
//
// Run: cd backend && DOTENV_CONFIG_PATH=$HOME/shana-erp/.env node -r dotenv/config scripts/backfill-audit-summaries.js
const { db, ready } = require('../database');
const { entityLabel, buildSummary } = require('../middleware/audit');

(async () => {
  await ready;
  const rows = await db.prepare('SELECT id, action, resource, resource_id, details FROM audit_logs WHERE summary IS NULL ORDER BY id').all();
  console.log('rows to backfill:', rows.length);
  let done = 0;
  for (const row of rows) {
    let body = {};
    try { const d = JSON.parse(row.details || '{}'); body = d.body || d || {}; } catch (e) {}

    let rid = null, sub = null;
    const rawId = row.resource_id == null ? null : String(row.resource_id);
    if (rawId && (/^\d+$/.test(rawId) || /^(INV|REC)-/i.test(rawId))) rid = rawId;
    else if (rawId) sub = rawId; // old middleware stored the sub-path word here

    // Heuristics: recover the real operation the old parser lost
    if (row.resource === 'fees' && sub === 'installments') {
      if (row.action === 'PUT' && body.payment_mode) sub = 'installments/pay';
      else if (row.action === 'POST' && body.reason) sub = 'installments/cancel';
    }
    if (row.resource === 'students' && sub === 'invoice' && row.action === 'POST' && body.reason) sub = 'invoice/cancel';

    const label = await entityLabel(row.resource, rid);
    const summary = buildSummary(row.action, row.resource, rid, sub, body, null, label);
    await db.prepare('UPDATE audit_logs SET sub_action=COALESCE(sub_action,?), entity_label=COALESCE(entity_label,?), summary=? WHERE id=? AND summary IS NULL')
      .run(sub, label, summary, row.id);
    done++;
    if (done % 200 === 0) console.log('...', done);
  }
  console.log('backfilled:', done);
  process.exit(0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });

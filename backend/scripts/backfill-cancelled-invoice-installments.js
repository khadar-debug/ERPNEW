#!/usr/bin/env node
/**
 * backfill-cancelled-invoice-installments.js
 *
 * One-time data correction that applies, to PAST cancellations, the cascade now
 * performed live by POST /students/invoice/:invoiceNumber/cancel: an invoice's
 * UNPAID (pending/overdue) installments are voided together with the invoice.
 * Invoices cancelled before that fix left their unpaid installments live —
 * still listed as due, still payable — against a voided document.
 *
 * What counts as affected (mirrors the live cascade exactly):
 *   A) Unpaid, live installments linked (invoice_id) to an invoice NUMBER that
 *      has NO live revision left. A number with a live latest revision was
 *      edited-and-reissued, not voided — its schedule lives on and is SKIPPED.
 *   B) Unpaid, live installments with a NULL invoice_id (legacy / reissue-rebuilt
 *      rows) belonging to a student who has at least one cancelled invoice and
 *      NO live invoice at all — the only claim that could own them is void.
 *
 * PAID rows are never touched (each holds an issued receipt; voiding a receipt
 * is a per-receipt admin action). Rows are stamped, never deleted.
 *
 * The stamped reason uses the same "Invoice <number> cancelled: <reason>" prefix
 * the live cascade writes, so a later /reissue of that number reinstates these
 * rows exactly like rows cancelled after the fix.
 *
 * Usage:
 *   node backend/scripts/backfill-cancelled-invoice-installments.js           # dry run (read-only)
 *   node backend/scripts/backfill-cancelled-invoice-installments.js --apply   # write the corrections
 */
const db = require('../db-adapter');

const APPLY = process.argv.includes('--apply');

(async () => {
  // A) linked rows whose invoice number is dead (no live revision)
  const linked = await db.prepare(`
    SELECT i.id, i.student_id, i.installment_number, i.amount, i.due_date, i.status,
           v.invoice_number, v.cancelled_reason, v.cancelled_at,
           u.name AS student_name, s.student_code AS student_code
      FROM installments i
      JOIN invoices v   ON v.id = i.invoice_id
      JOIN students s   ON s.id = i.student_id
      JOIN users u      ON u.id = s.user_id
     WHERE i.status <> 'paid'
       AND COALESCE(i.is_cancelled,0) = 0
       AND NOT EXISTS (SELECT 1 FROM invoices v2
                        WHERE v2.invoice_number = v.invoice_number
                          AND COALESCE(v2.is_cancelled,0) = 0)
     ORDER BY v.invoice_number, i.installment_number
  `).all();

  // B) unlinked (NULL invoice_id) rows of students with cancelled invoice(s) and no live invoice
  const unlinked = await db.prepare(`
    SELECT i.id, i.student_id, i.installment_number, i.amount, i.due_date, i.status,
           (SELECT v.invoice_number FROM invoices v
             WHERE v.student_id = i.student_id
             ORDER BY v.id DESC LIMIT 1) AS invoice_number,
           (SELECT v.cancelled_reason FROM invoices v
             WHERE v.student_id = i.student_id
             ORDER BY v.id DESC LIMIT 1) AS cancelled_reason,
           u.name AS student_name, s.student_code AS student_code
      FROM installments i
      JOIN students s ON s.id = i.student_id
      JOIN users u    ON u.id = s.user_id
     WHERE i.invoice_id IS NULL
       AND i.status <> 'paid'
       AND COALESCE(i.is_cancelled,0) = 0
       AND EXISTS (SELECT 1 FROM invoices v WHERE v.student_id = i.student_id
                     AND COALESCE(v.is_cancelled,0) = 1)
       AND NOT EXISTS (SELECT 1 FROM invoices v WHERE v.student_id = i.student_id
                     AND COALESCE(v.is_cancelled,0) = 0)
     ORDER BY s.student_code, i.installment_number
  `).all();

  const show = (rows, label) => {
    console.log(`\n${label}: ${rows.length} installment row(s)`);
    rows.forEach(r => console.log(
      `  inst #${r.installment_number} id=${r.id}  ₹${r.amount}  due ${r.due_date}  status=${r.status}` +
      `  | ${r.student_name} (${r.student_code})  invoice ${r.invoice_number}` +
      (r.cancelled_reason ? `  [invoice cancel reason: ${r.cancelled_reason}]` : '')
    ));
  };
  show(linked, 'A) Linked to a fully-cancelled invoice number');
  show(unlinked, 'B) Unlinked rows of students whose every invoice is cancelled');

  if (!APPLY) {
    console.log('\nDRY RUN — nothing written. Re-run with --apply to stamp these rows cancelled.');
    process.exit(0);
  }

  const stamp = db.prepare(
    `UPDATE installments SET is_cancelled=1, cancelled_reason=?,
            cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
      WHERE id=? AND status <> 'paid' AND COALESCE(is_cancelled,0)=0`
  );
  let n = 0;
  for (const r of [...linked, ...unlinked]) {
    const reason = `Invoice ${r.invoice_number} cancelled: ${r.cancelled_reason || 'invoice voided'} (backfill 2026-08-05)`;
    await stamp.run(reason, r.id);
    n++;
  }
  console.log(`\nAPPLIED — ${n} installment row(s) stamped cancelled.`);
  process.exit(0);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });

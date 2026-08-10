// Has this invoice or receipt actually reached the customer?
//
// One question, asked from several places, and it must be answered the same way every time —
// which is exactly why it lives here rather than being re-expressed inline in students.js and
// fees.js. Getting it subtly different in two routes would mean an invoice that reads as a
// safely-editable draft on one screen and as an issued document on another.
//
// WHAT THE ANSWER GOVERNS
// An invoice nobody has received is a draft in all but name: it can be corrected freely, it
// keeps its number with no revision stamp, and nothing is emailed. The first send ends that
// permanently — from then on a correction demands a reason, issues a numbered revision, and
// should prompt somebody to tell the student, because they are holding a document that is now
// wrong.
//
// THE RULE IS PER INVOICE NUMBER, NOT PER ROW
// A reissue keeps the invoice number and inserts a new row with revision + 1, so one number is
// a stack of rows. Once ANY row in that stack has been emailed the number is public forever,
// and a freshly created Rev 2 that nobody has received is STILL a correction. Confirmed as the
// intended rule, and it is the reason `invoiceNumberSent` aggregates rather than reading a
// single row.
//
// Writes stamp only the row that was really emailed, which is the more honest record — it says
// which revision the customer holds. The tempting alternative, copying the stamp onto every row
// sharing the number and onto each new reissue, would make reads a one-column check but breaks
// silently the first time somebody adds an insert path and forgets to propagate. An aggregate
// cannot be forgotten.
//
// See migrations/0007_track_document_sends.sql for the columns and for the deliberately
// over-inclusive backfill of rows that predate this tracking.

const { db } = require('../database');

// Stamp a delivered send onto the document(s) it carried.
//
// Best-effort by contract: the caller has ALREADY sent the mail, so a failure here must not
// become an error the user sees. A missing timestamp is a smaller problem than telling someone
// their email failed when it did not. Callers wrap this in try/catch and log.
//
// `invoiceId` is preferred over `invoiceNumber` when known, because a number can match several
// revisions and only the one actually rendered into the PDF should be stamped. When just the
// number is supplied we fall back to the LIVE revision, which is what buildInvoicePdf() would
// have rendered.
async function markDocumentSent({ invoiceNumber, invoiceId, installmentId, to }) {
  const now = "to_char(now(), 'YYYY-MM-DD HH24:MI:SS')";
  const addr = (to || '').trim() || null;

  if (invoiceId != null) {
    await db.prepare(
      `UPDATE invoices
          SET first_sent_at = COALESCE(first_sent_at, ${now}),
              first_sent_to = COALESCE(first_sent_to, ?),
              last_sent_at  = ${now},
              send_count    = COALESCE(send_count, 0) + 1
        WHERE id = ?`
    ).run(addr, invoiceId);
  } else if (invoiceNumber) {
    // No row id to hand — stamp the live revision, the one a PDF build resolves to.
    await db.prepare(
      `UPDATE invoices
          SET first_sent_at = COALESCE(first_sent_at, ${now}),
              first_sent_to = COALESCE(first_sent_to, ?),
              last_sent_at  = ${now},
              send_count    = COALESCE(send_count, 0) + 1
        WHERE id = (SELECT id FROM invoices WHERE invoice_number = ?
                     ORDER BY COALESCE(is_cancelled,0) ASC, revision DESC, id DESC LIMIT 1)`
    ).run(addr, invoiceNumber);
  }

  if (installmentId != null) {
    await db.prepare(
      `UPDATE installments
          SET first_sent_at = COALESCE(first_sent_at, ${now}),
              first_sent_to = COALESCE(first_sent_to, ?),
              last_sent_at  = ${now},
              send_count    = COALESCE(send_count, 0) + 1
        WHERE id = ?`
    ).run(addr, installmentId);
  }
}

// Has this invoice NUMBER ever reached a customer, under any revision?
// This is the authoritative test. Do not substitute a single-row check.
async function invoiceNumberSent(invoiceNumber) {
  if (!invoiceNumber) return false;
  const row = await db.prepare(
    `SELECT 1 AS hit FROM invoices
      WHERE invoice_number = ? AND first_sent_at IS NOT NULL LIMIT 1`
  ).get(invoiceNumber);
  return !!row;
}

// Has this receipt reached a customer — counting the whole cancel-and-reissue chain?
//
// A corrected receipt takes a FRESH number rather than a revision, so unlike an invoice each
// row is genuinely its own document. But the chain still matters for the question being asked:
// if REC-019 went out and was then voided and replaced by REC-020, the customer is holding a
// receipt, and changing what replaced it is a correction even though REC-020 itself has never
// been emailed. So walk cancels_installment_id in both directions from the given row.
//
// The walk is bounded. cancels_installment_id is a plain integer with no constraint stopping a
// cycle, and an unbounded walk here would hang a request rather than fail it.
async function receiptChainSent(installmentId) {
  if (installmentId == null) return false;
  const seen = new Set();
  let queue = [Number(installmentId)];
  while (queue.length && seen.size < 200) {
    const id = queue.shift();
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    const row = await db.prepare(
      'SELECT id, first_sent_at, cancels_installment_id FROM installments WHERE id = ?'
    ).get(id);
    if (!row) continue;
    if (row.first_sent_at != null) return true;
    if (row.cancels_installment_id != null) queue.push(Number(row.cancels_installment_id));
    // …and the other way: rows that were created to replace THIS one.
    const children = await db.prepare(
      'SELECT id FROM installments WHERE cancels_installment_id = ?'
    ).all(id);
    (children || []).forEach(c => queue.push(Number(c.id)));
  }
  return false;
}

module.exports = { markDocumentSent, invoiceNumberSent, receiptChainSent };

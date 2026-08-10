-- 0008 — correct a receipt IN PLACE, keeping its number, and keep the old values
--
-- WHY THIS EXISTS
-- Until now a receipt could only be corrected by voiding it and issuing a replacement:
-- POST /fees/installments/:id/cancel then /revise, which stamps is_cancelled=1 on the
-- original and inserts a new row with a FRESH receipt number (REC-019 voided, REC-020
-- issued, linked by cancels_installment_id). There was no Edit button on the receipt
-- viewer at all, and `openEditPaymentModal` in the frontend sat deliberately unreachable
-- with a comment saying not to wire it up "without deciding what happens to the receipt
-- the customer already has". This migration is that decision.
--
-- Requested: an Edit button that changes payment mode, reference/UTR, date AND amount,
-- WITHOUT changing the receipt number, leaving the identity block (student name, contact,
-- address) untouched. Revision history is kept only once the customer has actually been
-- emailed the receipt; before that a correction is housekeeping and is stamped but not
-- versioned. That is the same draft-vs-issued rule migration 0007 established for
-- invoices, and `lib/doc-sends.js:receiptChainSent()` — written for exactly this and until
-- now called from nowhere — is the test.
--
-- WHY IN PLACE, AND NOT THE INVOICE'S NEW-ROW MODEL
-- An invoice revision inserts a new row and marks the previous one is_cancelled=1. Copying
-- that here would have imported a bug that was fixed the SAME DAY: because the cancelled
-- flag meant both "superseded by an edit" and "genuinely voided", an edited invoice showed
-- up under a red "⚠ Cancelled documents — 1 cancelled invoice" notice. Editing a receipt
-- must never make it look voided, so an in-place edit sets NO cancellation flag and
-- inserts NO replacement row. A corrected receipt is structurally incapable of appearing
-- in the cancelled bucket, which is a stronger guarantee than remembering to exclude it.
--
-- It also keeps the arithmetic still. `amount_paid` on an invoice is derived as
-- SUM(amount) over that student's paid, non-cancelled installments, so an in-place amount
-- change is picked up on the next read with nothing to synchronise. The new-row model
-- would have had to void one row and add another to reach the same number.
--
-- CANCEL AND REISSUE IS NOT TOUCHED
-- Deliberately. Voiding a receipt (payment reversed, student withdrew) is a different act
-- from correcting one, and it keeps issuing a fresh number exactly as it does today. Only
-- the new Edit path preserves the number. Two correction paths with different numbering is
-- a real cost, and the reason it is worth paying is that changing /revise would rewrite the
-- meaning of receipts already issued to customers.

BEGIN;

-- Which version of this receipt the row currently holds. Mirrors invoices.revision, which
-- is also `INTEGER DEFAULT 1`, so "Rev 1" means the same thing on both documents.
--
-- It only ever advances on an edit made AFTER the receipt reached the customer. Unsent
-- edits leave it at 1, because a document nobody has received has no earlier version worth
-- naming — the student never saw one.
ALTER TABLE installments ADD COLUMN IF NOT EXISTS revision INTEGER DEFAULT 1;

-- The silent audit stamp for the UNSENT case. No revision, no reason prompt, but never
-- untraceable: a receipt is a financial record, and an edit that leaves nothing behind
-- cannot be explained to an auditor later. Overwritten by each edit — the last editor is
-- the one who matters here, and any edit worth a full history is by definition one that
-- happened after sending, which lands in installment_revisions below.
ALTER TABLE installments ADD COLUMN IF NOT EXISTS edited_at TEXT;
ALTER TABLE installments ADD COLUMN IF NOT EXISTS edited_by INTEGER REFERENCES users(id);

-- Existing rows are Rev 1: none of them has ever been corrected in place, because until
-- this migration there was no code path that could do it. DEFAULT 1 covers rows inserted
-- from here on; this covers the 63 already there, since ADD COLUMN with a DEFAULT
-- backfills in modern Postgres but an explicit UPDATE makes the intent legible and is
-- harmless if it is already true.
UPDATE installments SET revision = 1 WHERE revision IS NULL;

-- Prior values of a receipt that had ALREADY been emailed when it was corrected.
--
-- One row per superseded version, NOT per edit: an unsent correction writes nothing here.
-- So the presence of any row for an installment is itself the statement "this receipt was
-- changed after the customer had it", which is the only case anyone needs to reconstruct.
--
-- WHY A SEPARATE TABLE AND NOT MORE ROWS IN installments
-- Every financial sum in the app reads `installments` — amount_paid, total_due, the fees
-- tables, the reports. A history row living there would need excluding from each one, and
-- the first query that forgot would silently double-count a payment. Keeping old versions
-- out of that table means they cannot be summed by accident. This is the same reasoning
-- that makes an in-place edit safer than the invoice's new-row model, applied once more.
CREATE TABLE IF NOT EXISTS installment_revisions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The receipt this is a past version OF. The live row keeps its identity and its number,
  -- so this always points at a row that still exists and is still the current receipt.
  installment_id INTEGER NOT NULL REFERENCES installments(id),
  -- The revision number these values BELONGED TO, not the one that replaced them. So the
  -- first correction of a sent receipt writes revision=1 here and moves the live row to 2.
  revision INTEGER NOT NULL,
  -- The receipt number as it stood. Recorded even though an edit never changes it: if that
  -- rule is ever relaxed, a history that assumed it would quietly start lying.
  receipt_number TEXT,
  -- The four correctable fields, exactly as they were before the edit.
  amount REAL,
  payment_mode TEXT,
  reference_number TEXT,
  paid_date TEXT,
  -- Who replaced these values and when.
  edited_at TEXT,
  edited_by INTEGER REFERENCES users(id),
  -- Optional free text. Not demanded by the requirement, so not enforced here; a NULL
  -- reason must stay legal or the first correction made in a hurry fails at the database.
  reason TEXT
);

-- One receipt's history is always read whole and in order, and never searched by anything
-- else, so this single index is the entire access pattern.
CREATE INDEX IF NOT EXISTS idx_installment_revisions_installment
  ON installment_revisions (installment_id, revision);

COMMIT;

-- down: dropping installment_revisions discards the only record of what a receipt said
-- when the customer received it, which exists nowhere else — the live row holds the
-- corrected values and sent_emails does not store document contents. So this is a decision
-- to discard financial history, not a rollback. `revision`, `edited_at` and `edited_by` are
-- safe to drop by comparison: revision is reconstructible as 1 + the number of history rows,
-- and the edit stamp is a convenience copy. Run by hand only if you have decided that:
--
--   BEGIN;
--   DROP INDEX IF EXISTS idx_installment_revisions_installment;
--   DROP TABLE IF EXISTS installment_revisions;
--   ALTER TABLE installments DROP COLUMN IF EXISTS revision;
--   ALTER TABLE installments DROP COLUMN IF EXISTS edited_at;
--   ALTER TABLE installments DROP COLUMN IF EXISTS edited_by;
--   COMMIT;
--
-- NOTE ON THIS DATABASE: `installments` exists in TWO schemas — public (24 columns, live,
-- 63 rows) and backup_ist_shift (20 columns, a stale snapshot from migration 0003). The
-- search_path is "$user", public, so unqualified statements above hit the live table, which
-- is what is wanted. Do NOT schema-qualify these to backup_ist_shift, and do not "fix" that
-- snapshot to match — it is a point-in-time backup and altering it destroys its purpose.

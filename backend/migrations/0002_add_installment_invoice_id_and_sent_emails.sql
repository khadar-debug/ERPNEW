-- 0002 — installments.invoice_id + the sent_emails log
--
-- STATUS: ALREADY APPLIED TO PRODUCTION. This file is a record, not a task.
--
-- Verified against sahana-erp-rds (database `erp`) on 2026-08-03:
--   • installments.invoice_id      present, with FK installments_invoice_id_fkey
--   • sent_emails                  present, all 11 columns, defaults as below
--   • backfill                     ran: 29/29 installments whose student has
--                                  exactly one invoice are populated
--   • the feature is live          30 rows logged, 2026-08-01 → 2026-08-03
--
-- It is recorded here because backend/migrations/README.md makes this folder the
-- register of schema changes, and these two were applied by hand — the only
-- other place they exist is inside backend/database.js's boot-time statement
-- list, which is not a history and cannot be replayed selectively.
--
-- Re-running is safe: every statement is IF NOT EXISTS or idempotent by
-- construction. That matters for two cases — standing up a fresh environment
-- (see Phase 4 of CUTOVER.md), and the eventual migration runner recording this
-- as applied. Verify with:
--
--     \d installments        -- expect an invoice_id column
--     \d sent_emails         -- expect the table
--
-- Until a runner exists (Phase 3 of CUTOVER.md), keep this in sync with
-- backend/database.js by hand.

BEGIN;

-- Link each installment (and thus its receipt) to the SPECIFIC invoice it
-- belongs to, so a receipt shows the invoice for the course actually paid rather
-- than merely the student record's latest invoice.
ALTER TABLE installments ADD COLUMN IF NOT EXISTS invoice_id INTEGER REFERENCES invoices(id);

-- Backfill legacy rows ONLY where the student has exactly one invoice, so the
-- mapping is unambiguous. Students with several invoices are deliberately left
-- NULL: guessing would attach receipts to the wrong course, and NULL preserves
-- the pre-existing "latest invoice" fallback. New rows are stamped at creation,
-- which is why production shows more populated rows than this backfill accounts
-- for (37 total = 29 backfilled + 8 stamped since).
UPDATE installments SET invoice_id = (
    SELECT MIN(inv.id) FROM invoices inv WHERE inv.student_id = installments.student_id
  )
  WHERE invoice_id IS NULL
    AND (SELECT COUNT(*) FROM invoices inv2 WHERE inv2.student_id = installments.student_id) = 1;

-- Central log of EVERY email dispatched via notifications.sendEmail(), so the
-- admin "Sent Mails" page has a single source of truth. Written on both success
-- and failure (status = 'sent' | 'failed'). Logging is best-effort and must never
-- break mail delivery. `module` is a free-text tag of what triggered the send.
CREATE TABLE IF NOT EXISTS sent_emails (
  id SERIAL PRIMARY KEY,
  to_email TEXT,
  cc TEXT,
  bcc TEXT,
  subject TEXT,
  body TEXT,
  status TEXT DEFAULT 'sent',
  message_id TEXT,
  error TEXT,
  module TEXT,
  created_at TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

COMMIT;

-- down:
--   DROP TABLE IF EXISTS sent_emails;                          -- loses the send log
--   ALTER TABLE installments DROP COLUMN IF EXISTS invoice_id;  -- loses the invoice links
--
-- Both are destructive and neither is recoverable from the remaining data: the
-- send log has no other source, and the backfill cannot be recomputed for rows
-- whose student has since gained a second invoice. Snapshot before rolling back.

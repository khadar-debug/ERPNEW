-- 0007 — record WHEN an invoice or receipt actually reached the customer
--
-- WHY THIS EXISTS
-- As of 2026-08-04 nothing is emailed automatically: an admission is saved, an invoice is
-- raised, and the documents sit there until somebody presses Send. That was the point — an
-- admission is frequently saved half-right and corrected minutes later, and auto-sending
-- made every one of those mistakes visible to the customer instantly.
--
-- But it left the system unable to answer the question that now matters most: **has this
-- customer seen this document?** Until it can, it has to treat every edit identically, which
-- is wrong in both directions. Correcting a fee on an invoice nobody has received is
-- housekeeping and should be silent. Correcting the same fee after it has been emailed
-- changes a document that exists outside the building, and should demand a reason, issue a
-- numbered revision, and prompt somebody to tell the student.
--
-- The central `sent_emails` log (migration 0002) cannot answer it. It records the MESSAGE —
-- recipient, subject, body, status — with no structured link back to the document. The
-- invoice number survives only as free text inside a subject line, and
-- POST /students/email-docs calls notify.sendEmail() with no `module` tag at all, so
-- document sends are not even distinguishable from any other mail. Answering "was
-- INV-2026-034 sent?" by pattern-matching subject lines would be guesswork built on
-- wording that changes.
--
-- So the fact is recorded against the document itself.
--
--   first_sent_at   the first time THIS ROW was emailed to a customer. NULL means it never
--                   was. This is the column the whole draft-vs-issued distinction rests on.
--   first_sent_to   the address it went to, so "has the customer got it" can be answered
--                   with WHICH customer. A separate column rather than trusting the
--                   student's current email, which may since have been corrected.
--   last_sent_at    the most recent send. A document can legitimately be re-sent many times
--                   (the student lost it, the parent wants a copy) and only the FIRST send
--                   ends the draft period, so the two timestamps cannot share a column.
--   send_count      how many times in total. Diagnostic: a document sent nine times usually
--                   means somebody is fighting a delivery problem.
--
-- SENT-NESS BELONGS TO THE INVOICE NUMBER, NOT TO THE ROW
-- A reissue keeps the invoice number and inserts a new row with revision + 1, so one number
-- is a stack of rows. Once ANY row in that stack has been emailed, the number is public
-- forever and every later change is a correction — including a change to a freshly created
-- Rev 2 that nobody has received yet. This was confirmed explicitly as the intended rule.
--
-- Note carefully what that means for reads. The authoritative test is NOT
-- `inv.first_sent_at IS NOT NULL` on one row; it is
--
--     EXISTS (SELECT 1 FROM invoices x
--              WHERE x.invoice_number = inv.invoice_number
--                AND x.first_sent_at IS NOT NULL)
--
-- Writes therefore stamp ONLY the row that was actually emailed — which is also the more
-- honest record, since it says which revision the customer holds. The alternative (copying
-- the stamp onto every row sharing the number, and onto each new reissue) would make reads
-- a one-column check but would mean the rule silently breaks the first time somebody adds
-- an insert path and forgets to propagate. The aggregate cannot be forgotten.
--
-- RECEIPTS DIFFER, DELIBERATELY
-- A corrected receipt takes a FRESH receipt number rather than a revision (installments has
-- no revision column), linked back through cancels_installment_id. So a receipt row IS its
-- own document and the per-row stamp is the whole answer for that row. Where the chain
-- matters — the customer holds REC-019, which has been voided and replaced by REC-020 — walk
-- cancels_installment_id, exactly as /revise already does to find the schedule slot.
--
-- ── THE BACKFILL IS DELIBERATELY OVER-INCLUSIVE ──────────────────────────────────────────
-- Every invoice raised through the admission form before today WAS emailed on save: the old
-- saveAdmissionAPI called /email-docs the moment the row was written. So leaving historic
-- rows NULL would tell the system that thousands of documents customers are holding have
-- never been sent, and it would then let staff edit them in silence. That is the one failure
-- mode worth engineering against.
--
-- The two errors are not symmetrical:
--   • marking a document sent when it was not  → costs a reason and a revision number that
--     were not strictly necessary. Annoying. Never dangerous.
--   • marking it unsent when it was            → a silent, unrecorded edit to a document the
--     customer already has, with no reason captured and no prompt to tell them.
--
-- So every row created before the no-auto-email deploy is marked sent. Some of them were not
-- (bulk-imported rows, and any invoice raised for a student whose only address is an
-- auto-generated @rooman.local login, which has no inbox). Those are accepted false
-- positives. `first_sent_to` is set to a sentinel rather than an address, because we do not
-- know where they went and inventing a recipient would be a fabricated record — a report
-- over this column must read the sentinel as "sent before this was tracked", not as an
-- address.
--
-- The cutoff is the exact deploy that removed the automatic sends: pm2 restart #148 from
-- backups/deploy-20260804-090614. invoices.created_at carries a time, so this is precise
-- rather than a whole-day guess — invoices raised earlier this morning were still
-- auto-emailed and are correctly caught.
--
-- Keep in sync with backend/database.js's boot-time statement list by hand (there is still
-- no migration runner — see backend/migrations/README.md). database.js is NOT in
-- deploy-changes.sh's MAP so its copy of these ALTERs does not ship; THIS FILE applied
-- against the shared RDS instance is what creates the columns, and because local dev and
-- production share ONE database, applying it once covers both.
--
-- Re-running is safe. The ALTERs are IF NOT EXISTS and both backfills are guarded by
-- `first_sent_at IS NULL`, so a second run cannot overwrite a real send that has since been
-- recorded. Verify with:
--
--     \d invoices        -- expect first_sent_at, first_sent_to, last_sent_at, send_count
--     \d installments    -- the same four
--     SELECT COUNT(*) FILTER (WHERE first_sent_at IS NULL) AS unsent,
--            COUNT(*) FILTER (WHERE first_sent_at IS NOT NULL) AS sent FROM invoices;

BEGIN;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS first_sent_at TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS first_sent_to TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS last_sent_at TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS send_count INTEGER DEFAULT 0;

ALTER TABLE installments ADD COLUMN IF NOT EXISTS first_sent_at TEXT;
ALTER TABLE installments ADD COLUMN IF NOT EXISTS first_sent_to TEXT;
ALTER TABLE installments ADD COLUMN IF NOT EXISTS last_sent_at TEXT;
ALTER TABLE installments ADD COLUMN IF NOT EXISTS send_count INTEGER DEFAULT 0;

-- Historic invoices: raised while the admission form still auto-emailed, so treat as sent.
UPDATE invoices
   SET first_sent_at = COALESCE(created_at, invoice_date || ' 00:00:00'),
       last_sent_at  = COALESCE(created_at, invoice_date || ' 00:00:00'),
       first_sent_to = '(not recorded - sent before tracking existed)',
       send_count    = 1
 WHERE first_sent_at IS NULL
   AND COALESCE(created_at, invoice_date || ' 00:00:00') < '2026-08-04 09:06:14';

-- Historic receipts: same reasoning. Only PAID rows are documents at all — an unpaid
-- installment is a schedule slot with no receipt number and nothing that could have been
-- emailed, so it must stay NULL rather than being marked sent.
UPDATE installments
   SET first_sent_at = COALESCE(paid_date || ' 00:00:00', '2026-01-01 00:00:00'),
       last_sent_at  = COALESCE(paid_date || ' 00:00:00', '2026-01-01 00:00:00'),
       first_sent_to = '(not recorded - sent before tracking existed)',
       send_count    = 1
 WHERE first_sent_at IS NULL
   AND status = 'paid'
   AND receipt_number IS NOT NULL
   AND COALESCE(paid_date, '1970-01-01') < '2026-08-04';

COMMIT;

-- down: these columns are the ONLY record of which documents have reached customers. Once
-- real sends have been stamped, that information exists nowhere else — sent_emails cannot
-- reconstruct it (see the header). Dropping them is therefore a deliberate decision to
-- discard data, not a rollback step. Run by hand only if you have decided that:
--
--   BEGIN;
--   ALTER TABLE invoices     DROP COLUMN IF EXISTS first_sent_at;
--   ALTER TABLE invoices     DROP COLUMN IF EXISTS first_sent_to;
--   ALTER TABLE invoices     DROP COLUMN IF EXISTS last_sent_at;
--   ALTER TABLE invoices     DROP COLUMN IF EXISTS send_count;
--   ALTER TABLE installments DROP COLUMN IF EXISTS first_sent_at;
--   ALTER TABLE installments DROP COLUMN IF EXISTS first_sent_to;
--   ALTER TABLE installments DROP COLUMN IF EXISTS last_sent_at;
--   ALTER TABLE installments DROP COLUMN IF EXISTS send_count;
--   COMMIT;
--
-- To undo ONLY the backfill while keeping the columns (e.g. if the over-inclusive rule
-- proves wrong), the sentinel makes the guessed rows identifiable and nothing else uses it:
--
--   UPDATE invoices     SET first_sent_at=NULL, last_sent_at=NULL, first_sent_to=NULL,
--                           send_count=0
--     WHERE first_sent_to = '(not recorded - sent before tracking existed)';
--   UPDATE installments SET first_sent_at=NULL, last_sent_at=NULL, first_sent_to=NULL,
--                           send_count=0
--     WHERE first_sent_to = '(not recorded - sent before tracking existed)';

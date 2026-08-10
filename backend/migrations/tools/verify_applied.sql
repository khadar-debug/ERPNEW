-- verify_applied.sql — which migrations in backend/migrations/ have been applied?
--
-- READ-ONLY. No BEGIN, no writes, safe against production.
--
--   psql "$DATABASE_URL" -f backend/migrations/tools/verify_applied.sql
--
-- ── READ THE "conclusive" COLUMN BEFORE TRUSTING A ROW ──────────────────────
--
-- There is no migration ledger in this schema. Nothing records what ran, so this
-- script infers it from observable effects — and for the pure-DDL migrations that
-- inference is genuinely weak, for one specific reason:
--
--   backend/database.js runs ~963 lines of CREATE TABLE IF NOT EXISTS plus a list
--   of ALTER TABLE ... ADD COLUMN IF NOT EXISTS at EVERY BOOT, and it creates most
--   of what 0002/0006/0007/0008 create.
--
-- So a present column proves the app has booted, NOT that the migration file was
-- run. For those migrations that distinction does not matter: they are idempotent
-- ADD COLUMN IF NOT EXISTS, the end state is identical either way, and running
-- them again is a no-op. They are reported as 'end state present' rather than
-- 'applied', because that is all that can honestly be claimed.
--
-- The migrations where it DOES matter are the data migrations — 0003, 0004, 0005.
-- Those rewrote rows that already existed, so repeating one corrupts data rather
-- than doing nothing. 0003 in particular would put every timestamp 11 hours ahead
-- with nothing in the data to reveal it, which is why it writes a sentinel and
-- refuses a second run. Those rows below ARE conclusive.

\pset border 2
\echo ''
\echo '=== migration status ==='

SELECT * FROM (
  -- 0001 — email_tracking appears in NO other source; database.js never creates
  -- it (0 references). Its presence is therefore real evidence.
  SELECT '0001_create_email_tracking' AS migration,
         CASE WHEN to_regclass('public.email_tracking') IS NOT NULL
              THEN 'APPLIED — table exists' ELSE 'NOT APPLIED — table missing' END AS status,
         'yes — database.js does not create this table' AS conclusive,
         1 AS ord

  UNION ALL
  SELECT '0002_installment_invoice_id',
         CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_name='installments' AND column_name='invoice_id')
               AND to_regclass('public.sent_emails') IS NOT NULL
              THEN 'end state present' ELSE 'INCOMPLETE' END,
         'no — database.js also creates both; idempotent either way', 2

  -- 0003 — the sentinel. This is the one row here that is definitive, and the one
  -- that matters most: re-running would double-shift every timestamp.
  UNION ALL
  SELECT '0003_shift_timestamps_to_ist',
         COALESCE((SELECT 'APPLIED at ' || value FROM app_settings
                    WHERE key='timestamps_shifted_to_ist'),
                  'NOT APPLIED — no sentinel row'),
         'YES — definitive, written by the migration itself', 3

  UNION ALL
  SELECT '0004_correct_utc_stragglers',
         CASE WHEN to_regclass('backup_ist_shift.straggler_fix_log') IS NULL
              THEN 'NOT APPLIED — log table missing'
              ELSE 'APPLIED — log table exists' END,
         'yes — nothing else creates the backup_ist_shift schema', 4

  UNION ALL
  SELECT '0005_resync_student_fees',
         CASE WHEN to_regclass('backup_ist_shift.student_fee_resync_log') IS NULL
              THEN 'NOT APPLIED — log table missing'
              ELSE 'APPLIED — log table exists' END,
         'yes — nothing else creates the backup_ist_shift schema', 5

  UNION ALL
  SELECT '0006_manual_discount_reason',
         CASE WHEN (SELECT count(*) FROM information_schema.columns
                     WHERE table_name='invoices'
                       AND column_name IN ('manual_discount_reason','manual_discount_note')) = 2
              THEN 'end state present' ELSE 'INCOMPLETE' END,
         'no — database.js adds these too; idempotent either way', 6

  UNION ALL
  SELECT '0007_track_document_sends',
         (SELECT (count(*) || ' of 4 invoice send-columns present')
            FROM information_schema.columns
           WHERE table_name='invoices'
             AND column_name IN ('first_sent_at','first_sent_to','last_sent_at','send_count')),
         'no — database.js adds these too; idempotent either way', 7

  UNION ALL
  SELECT '0008_receipt_in_place_revisions',
         CASE WHEN to_regclass('public.installment_revisions') IS NOT NULL
               AND EXISTS (SELECT 1 FROM information_schema.columns
                            WHERE table_name='installments' AND column_name='revision')
              THEN 'end state present' ELSE 'INCOMPLETE' END,
         'no — database.js creates both; idempotent either way', 8
) t ORDER BY ord;

\echo ''
\echo '=== the five tables database.js creates inside request handlers, not at boot ==='
\echo '(README.md flags these as the reason a baseline cannot be generated safely)'

SELECT c.relname AS table_name,
       CASE WHEN to_regclass('public.' || c.relname) IS NOT NULL THEN 'exists' ELSE 'missing' END AS status
FROM (VALUES ('user_documents'),('user_centers'),('call_virtual_numbers'),('call_number_users')) AS c(relname);

\echo ''
\echo '=== backup schema from the IST migrations (0003-0005) ==='

SELECT nspname AS schema,
       (SELECT count(*) FROM pg_class WHERE relnamespace = n.oid AND relkind='r') AS tables
FROM pg_namespace n WHERE nspname = 'backup_ist_shift';

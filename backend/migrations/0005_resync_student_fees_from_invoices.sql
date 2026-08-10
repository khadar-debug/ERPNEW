-- Re-derive students.total_fee (and the rest of the fee columns + fee_plan) from the
-- invoices that actually exist, for every student whose stored figures disagree.
--
-- WHY THIS EXISTS
-- students.total_fee / base_fee / center_discount_amount / manual_discount_amount /
-- gst_amount duplicate what the invoices already say. Two separate code paths let the
-- copy drift away from the original:
--
--   1. POST /students, returning-person branch. It ADDED the new admission's figures to
--      whatever was already on the row: total_fee = total_fee + new_total. Where the
--      existing value came from bulk-import or was typed in by hand it had no invoice
--      behind it, so the row ended up holding one real invoiced fee plus one phantom.
--      This is the revision-1 drift: 5 students admitted 2026-07-29 whose total_fee is
--      base_fee + invoice_total.
--
--   2. POST /students/invoice/:no/reissue (Edit Invoice). It rewrote the invoice AND the
--      installment schedule but never touched the students row, so the admission kept
--      its pre-edit fee. This is the revision-2 drift (Nayana Rao: invoice ₹10,000,
--      admission ₹9,000, plan '3-installment' against 1 live installment).
--
-- Both are fixed forward in routes/students.js by syncStudentFeesFromInvoices(), which
-- DERIVES these columns instead of nudging them. This migration applies the same
-- derivation once to the rows that already drifted.
--
-- WHAT COUNTS AS THE TRUTH
-- Only LIVE invoices (is_cancelled = 0). A reissue voids the superseded revision and
-- inserts the corrected one under the same number, so filtering cancelled rows out
-- leaves exactly one row per invoice number: the revision currently in force.
--
-- A student with NO live invoice is LEFT ALONE. Zero live invoices is not evidence of a
-- zero fee — no-fee admissions and records predating invoicing both look like that, and
-- zeroing them would destroy a real figure. Same guard as the application helper.
--
-- fee_plan is only relabelled when the stored plan makes a claim about the number of
-- installments and that claim is now false. 'custom' and 'no-fee' assert nothing about
-- the row count, so they are never touched.
--
-- Idempotent: a second run finds nothing to change. Safe to re-run.

BEGIN;

-- psql connects directly and never receives the connection-pool's
-- `options: -c timezone=...`, so without this the log's fixed_at would be stamped in
-- UTC. This is the exact mistake migration 0003 made with its app_settings marker.
SET TIME ZONE 'Asia/Kolkata';

-- Full snapshot of every students row we are about to touch, so the down section can
-- restore byte-for-byte rather than recomputing and hoping.
CREATE SCHEMA IF NOT EXISTS backup_ist_shift;

CREATE TABLE IF NOT EXISTS backup_ist_shift.student_fee_resync_log (
  id                 INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id         INTEGER NOT NULL,
  student_name       TEXT,
  old_total_fee      NUMERIC, new_total_fee      NUMERIC,
  old_base_fee       NUMERIC, new_base_fee       NUMERIC,
  old_center_disc    NUMERIC, new_center_disc    NUMERIC,
  old_manual_disc    NUMERIC, new_manual_disc    NUMERIC,
  old_gst_amount     NUMERIC, new_gst_amount     NUMERIC,
  old_gst_applied    INTEGER, new_gst_applied    INTEGER,
  old_fee_plan       TEXT,    new_fee_plan       TEXT,
  live_invoices      INTEGER,
  live_installments  INTEGER,
  fixed_at           TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
);

-- The derivation is materialised into a temp table first. Doing the log INSERT and the
-- students UPDATE as two plain statements against one settled set of rows is far easier
-- to verify than a single chained data-modifying CTE, and it guarantees the log and the
-- update cannot disagree about which rows were touched.
CREATE TEMP TABLE fee_resync_target ON COMMIT DROP AS
WITH inv AS (
  -- Sum the live invoices per student. gst_applied is a flag, not an amount, so it is
  -- carried as "did ANY live invoice apply GST".
  SELECT student_id,
         count(*)                                        AS n_inv,
         round(COALESCE(sum(total), 0))                   AS total,
         round(COALESCE(sum(base_fee), 0))                AS base,
         round(COALESCE(sum(center_discount_amount), 0))  AS cdisc,
         round(COALESCE(sum(manual_discount_amount), 0))  AS mdisc,
         round(COALESCE(sum(gst_amount), 0))              AS gst,
         CASE WHEN max(COALESCE(gst_applied, 0)) > 0 THEN 1 ELSE 0 END AS gst_applied
    FROM invoices
   WHERE COALESCE(is_cancelled, 0) = 0
   GROUP BY student_id
), sched AS (
  SELECT student_id,
         count(*)                       AS n_inst,
         count(DISTINCT round(amount))   AS distinct_amounts,
         round(COALESCE(sum(amount), 0))  AS sched_total
    FROM installments
   WHERE COALESCE(is_cancelled, 0) = 0
   GROUP BY student_id
), target AS (
  SELECT s.id,
         u.name                             AS student_name,
         s.total_fee                        AS old_total,
         s.base_fee                         AS old_base,
         s.center_discount_amount           AS old_cdisc,
         s.manual_discount_amount           AS old_mdisc,
         s.gst_amount                       AS old_gst,
         COALESCE(s.gst_applied, 0)         AS old_gst_applied,
         s.fee_plan                         AS old_plan,
         i.n_inv, i.total, i.base, i.cdisc, i.mdisc, i.gst, i.gst_applied,
         COALESCE(sc.n_inst, 0)             AS n_inst,
         COALESCE(sc.distinct_amounts, 0)   AS distinct_amounts,
         COALESCE(sc.sched_total, 0)        AS sched_total,
         -- Expected installment count implied by the STORED plan. NULL for 'custom',
         -- 'no-fee' and anything unrecognised, which is what keeps them untouched.
         CASE s.fee_plan
           WHEN 'full'          THEN 1
           WHEN 'lump-sum'      THEN 1
           WHEN '3-installment' THEN 3
           WHEN '6-installment' THEN 6
           ELSE NULL
         END                                AS expected_inst
    FROM students s
    JOIN users u ON u.id = s.user_id
    JOIN inv   i ON i.student_id = s.id      -- INNER JOIN = no live invoice, no change
    LEFT JOIN sched sc ON sc.student_id = s.id
), resolved AS (
  SELECT t.*,
         -- Mirrors syncStudentFeesFromInvoices(): relabel only when the stored plan
         -- states a row count and the live schedule contradicts it — AND the schedule
         -- itself reconciles to the invoice. A schedule that does not add up is
         -- unreliable (the known cause is a voided payment whose reopened slot was never
         -- closed, so one installment number appears twice among the live rows), and
         -- deriving a plan from a row count that includes a duplicate would only record
         -- a second wrong answer. Those rows keep their stored plan and are reported by
         -- the "schedule does not reconcile" check below.
         CASE
           WHEN t.n_inst = 0 OR t.sched_total <> t.total THEN t.old_plan
           WHEN t.expected_inst IS NULL OR t.expected_inst = t.n_inst THEN t.old_plan
           WHEN t.n_inst = 1 THEN 'full'
           WHEN t.n_inst = 3 AND t.distinct_amounts = 1 THEN '3-installment'
           WHEN t.n_inst = 6 AND t.distinct_amounts = 1 THEN '6-installment'
           ELSE 'custom'
         END AS new_plan
    FROM target t
)
SELECT * FROM resolved r
 WHERE round(COALESCE(r.old_total, 0)) <> r.total
    OR round(COALESCE(r.old_base,  0)) <> r.base
    OR round(COALESCE(r.old_cdisc, 0)) <> r.cdisc
    OR round(COALESCE(r.old_mdisc, 0)) <> r.mdisc
    OR round(COALESCE(r.old_gst,   0)) <> r.gst
    OR r.old_gst_applied              <> r.gst_applied
    OR COALESCE(r.old_plan, '')       <> COALESCE(r.new_plan, '');

DO $guard$
BEGIN
  -- Refuse to run twice. A second run would log a second set of "old" values that are
  -- really the already-corrected ones, which would make the down section restore the
  -- wrong figures.
  IF EXISTS (SELECT 1 FROM backup_ist_shift.student_fee_resync_log) THEN
    RAISE EXCEPTION 'student_fee_resync_log already has rows — 0005 has already been applied. '
      'Re-running would corrupt the rollback trail. Inspect the log, or truncate it '
      'deliberately if you really mean to re-derive.';
  END IF;
  RAISE NOTICE '0005: % student(s) need re-deriving', (SELECT count(*) FROM fee_resync_target);
END
$guard$;

INSERT INTO backup_ist_shift.student_fee_resync_log
  (student_id, student_name,
   old_total_fee, new_total_fee, old_base_fee, new_base_fee,
   old_center_disc, new_center_disc, old_manual_disc, new_manual_disc,
   old_gst_amount, new_gst_amount, old_gst_applied, new_gst_applied,
   old_fee_plan, new_fee_plan, live_invoices, live_installments)
SELECT id, student_name,
       old_total, total, old_base, base,
       old_cdisc, cdisc, old_mdisc, mdisc,
       old_gst, gst, old_gst_applied, gst_applied,
       old_plan, new_plan, n_inv, n_inst
  FROM fee_resync_target;

UPDATE students s
   SET total_fee              = t.total,
       base_fee               = t.base,
       center_discount_amount = t.cdisc,
       manual_discount_amount = t.mdisc,
       gst_amount             = t.gst,
       gst_applied            = t.gst_applied,
       fee_plan               = t.new_plan
  FROM fee_resync_target t
 WHERE s.id = t.id;

COMMIT;

-- ─────────────────────────────────────────────────────────────────────────────────
-- VERIFY (read-only; run after COMMIT)
-- ─────────────────────────────────────────────────────────────────────────────────
\echo ''
\echo '=== What changed ==='
SELECT student_id, student_name,
       old_total_fee, new_total_fee,
       old_fee_plan, new_fee_plan,
       live_invoices, live_installments
FROM backup_ist_shift.student_fee_resync_log
ORDER BY student_id;

\echo ''
\echo '=== Remaining drift (expected: 0 rows) ==='
WITH inv AS (
  SELECT student_id, round(COALESCE(sum(total),0)) AS invoiced
    FROM invoices WHERE COALESCE(is_cancelled,0)=0 GROUP BY student_id)
SELECT u.name, s.id AS student_id, round(COALESCE(s.total_fee,0)) AS total_fee, i.invoiced
FROM students s
JOIN users u ON u.id = s.user_id
JOIN inv   i ON i.student_id = s.id
WHERE round(COALESCE(s.total_fee,0)) <> i.invoiced
ORDER BY u.name;

\echo ''
\echo '=== Schedules that do not reconcile to their invoice — NOT fixed here, review ==='
\echo '--- a duplicated live installment number is the usual cause (voided payment whose'
\echo '--- reopened slot was never closed). Deleting a financial row is not this'
\echo '--- migration''s call, so these are reported rather than changed.'
WITH inv AS (
  SELECT student_id, round(COALESCE(sum(total),0)) AS invoiced
    FROM invoices WHERE COALESCE(is_cancelled,0)=0 GROUP BY student_id),
sched AS (
  SELECT student_id, round(COALESCE(sum(amount),0)) AS sched_total, count(*) AS n_inst,
         count(*) - count(DISTINCT installment_number) AS duplicate_slots
    FROM installments WHERE COALESCE(is_cancelled,0)=0 GROUP BY student_id)
SELECT u.name, s.id AS student_id, i.invoiced, sc.sched_total,
       sc.sched_total - i.invoiced AS difference, sc.n_inst, sc.duplicate_slots
FROM students s
JOIN users u ON u.id = s.user_id
JOIN inv   i  ON i.student_id = s.id
JOIN sched sc ON sc.student_id = s.id
WHERE sc.sched_total <> i.invoiced
ORDER BY u.name;

\echo ''
\echo '=== Plans that still contradict their schedule (expected: only unreconciled rows) ==='
WITH sched AS (
  SELECT student_id, count(*) AS n_inst
    FROM installments WHERE COALESCE(is_cancelled,0)=0 GROUP BY student_id)
SELECT u.name, s.id AS student_id, s.fee_plan, sc.n_inst
FROM students s
JOIN users u ON u.id = s.user_id
JOIN sched sc ON sc.student_id = s.id
WHERE CASE s.fee_plan WHEN 'full' THEN 1 WHEN 'lump-sum' THEN 1
                      WHEN '3-installment' THEN 3 WHEN '6-installment' THEN 6 END
      IS DISTINCT FROM NULL
  AND CASE s.fee_plan WHEN 'full' THEN 1 WHEN 'lump-sum' THEN 1
                      WHEN '3-installment' THEN 3 WHEN '6-installment' THEN 6 END <> sc.n_inst
ORDER BY u.name;


-- ─────────────────────────────────────────────────────────────────────────────────
-- down:
-- ─────────────────────────────────────────────────────────────────────────────────
-- Restores every column this migration wrote, from the per-row snapshot in
-- student_fee_resync_log. Values are replayed verbatim rather than recomputed, so the
-- rows return to exactly what they held beforehand — including the drifted figures,
-- since reverting a correction means putting the original error back.
--
-- The log is emptied at the end so that 0005 can be applied again afterwards (the
-- re-run guard keys off the log being non-empty).
--
-- BEGIN;
-- SET TIME ZONE 'Asia/Kolkata';
--
-- UPDATE students s
--    SET total_fee              = l.old_total_fee,
--        base_fee               = l.old_base_fee,
--        center_discount_amount = l.old_center_disc,
--        manual_discount_amount = l.old_manual_disc,
--        gst_amount             = l.old_gst_amount,
--        gst_applied            = l.old_gst_applied,
--        fee_plan               = l.old_fee_plan
--   FROM backup_ist_shift.student_fee_resync_log l
--  WHERE s.id = l.student_id;
--
-- -- Confirm the restore landed before clearing the trail.
-- SELECT count(*) AS still_differing
--   FROM students s
--   JOIN backup_ist_shift.student_fee_resync_log l ON l.student_id = s.id
--  WHERE round(COALESCE(s.total_fee,0)) <> round(COALESCE(l.old_total_fee,0))
--     OR COALESCE(s.fee_plan,'')        <> COALESCE(l.old_fee_plan,'');
--
-- TRUNCATE backup_ist_shift.student_fee_resync_log;
-- COMMIT;
--
-- NOTE: rolling this back does NOT undo the application-side fix. Once the new
-- routes/students.js is running, the next invoice change for a student re-derives their
-- fee columns and corrects them again. To truly return to the old behaviour you must
-- also redeploy the previous routes/students.js.

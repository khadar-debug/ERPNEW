-- Detect timestamp values still written in UTC after migration 0003.
--
-- WHY THIS EXISTS
-- 0003 shifted every machine timestamp in the shared RDS database from UTC to
-- IST. What was NOT known at the time is that a second instance
-- (hub.rooman.com:/home/ubuntu/rooman-erp) runs against the SAME database and
-- still has the old code, so it keeps stamping rows with UTC now(). The column
-- therefore holds correct IST history plus a growing tail of UTC rows.
--
-- HOW A UTC ROW IS IDENTIFIED — WITHOUT GUESSING
-- The one thing that cannot lie is backup_ist_shift.<table>, the full-row
-- snapshot 0003 took immediately before it changed anything. Every row now in
-- public falls into exactly one of four cases:
--
--   1. present in backup, current = backup + 5:30      -> shifted by 0003, correct
--   2. present in backup, current <> backup + 5:30     -> rewritten after 0003
--   3. absent from backup                              -> inserted after 0003
--   4. absent from backup, but written by the LOCAL app -> already IST, correct
--
-- Cases 2 and 3 are post-0003 writes. Whether such a write is UTC or IST is then
-- decided by a single unambiguous fact: 0003 committed at 12:15:53 IST, so no
-- correct IST stamp written after it can read earlier than that. Anything
-- post-0003 that reads BEFORE the commit instant is 5h30m behind, i.e. UTC.
-- That separates case 3 from case 4 without needing to know who wrote the row.
--
-- The cutoff must be given in IST. The obvious candidate — the app_settings
-- marker 'timestamps_shifted_to_ist' — is WRONG for this: psql wrote it, and
-- psql connects directly without the pool's `options: -c timezone=...`, so the
-- marker itself is a UTC string (06:45:37). Its IST equivalent is 12:15:37.
-- The cutoff below is hardcoded rather than read from the marker for exactly
-- that reason.
--
-- ── TWO CLASSES OF KNOWN FALSE POSITIVE, BOTH EXCLUDED BELOW ─────────────────
-- Run as-written above, this reported 5 rows AFTER 0004 had already fixed
-- everything. Both causes are benign, and both are excluded so that a future run
-- returning anything at all means a real new problem:
--
--   a) Rows 0004 already corrected. Adding 5:30 to a 06:45:37 stamp yields
--      12:15:37 — which is still a few seconds BEFORE the 12:15:53 cutoff, so the
--      window test flags the corrected value all over again. Left in, it would
--      invite someone to "fix" these a second time and push them to 17:45.
--      Excluded by matching against backup_ist_shift.straggler_fix_log, the
--      per-row record 0004 wrote of exactly what it changed.
--
--   b) The two email_templates values 0003 normalised from ISO-with-Z
--      ('2026-07-24T10:18:35.726Z' -> '2026-07-24 15:48:35'). These are correct;
--      they differ from backup+5:30 only by the milliseconds the target format
--      drops. Excluded by the lower window bound, since every genuine straggler
--      was written on 2026-08-04.
--
-- Read-only. Reports counts and the earliest/latest offender per column.

-- NB: the cutoff is declared inside the DO block below, not as a \set variable —
-- psql does not interpolate its variables inside dollar-quoted strings, so
-- :'cutoff' would reach the server verbatim and fail to parse.

CREATE TEMP TABLE straggler_report (
  tbl text, col text, pk text, utc_rows bigint, first_seen text, last_seen text, note text
);

DO $detect$
DECLARE
  pairs text[][] := ARRAY[
    ['approval_requests','created_at'],['approval_requests','decided_at'],
    ['app_settings','updated_at'],['attendance','marked_at'],
    ['audit_logs','created_at'],['call_agents','updated_at'],
    ['call_virtual_numbers','created_at'],['custom_roles','created_at'],
    ['email_templates','created_at'],['email_templates','updated_at'],
    ['email_tracking','first_clicked_at'],['email_tracking','first_opened_at'],
    ['email_tracking','last_clicked_at'],['email_tracking','last_opened_at'],
    ['email_tracking','sent_at'],['escalation_ladders','updated_at'],
    ['escalation_settings','updated_at'],['external_ticket_attachments','created_at'],
    ['external_ticket_emails','created_at'],['external_tickets','created_at'],
    ['external_tickets','last_emailed_at'],['holidays','created_at'],
    ['installments','cancelled_at'],['installments','refunded_at'],
    ['invoices','cancelled_at'],['invoices','created_at'],
    ['lead_activities','created_at'],['lead_custom_fields','created_at'],
    ['leads','created_at'],['leads','updated_at'],
    ['leaves','applied_at'],['leaves','updated_at'],
    ['modules','created_at'],['notification_templates','updated_at'],
    ['role_settings','updated_at'],['sent_emails','created_at'],
    ['student_notes','created_at'],['submissions','graded_at'],
    ['submissions','submitted_at'],['syllabus_module_files','uploaded_at'],
    ['syllabus_modules','created_at'],['ticket_attachments','created_at'],
    ['ticket_escalations','created_at'],['ticket_followups','created_at'],
    ['tickets','closed_at'],['tickets','created_at'],['tickets','due_at'],
    ['tickets','last_response_at'],['tickets','resolved_at'],['tickets','updated_at'],
    ['user_documents','uploaded_at'],['users','created_at'],['users','last_login']
  ];
  -- The join key is looked up from the real PRIMARY KEY rather than assumed to be
  -- "id". Several tables (app_settings, role_settings, escalation_settings,
  -- escalation_ladders, call_agents, call_number_users) use a natural or
  -- composite key, and hardcoding a list of them is how this script first broke.
  t text; c text; pk text; join_on text; pk_expr text; i int;
  -- Lower bound of the window: every genuine straggler was written on the day 0003
  -- ran. Excludes the correctly-normalised 2026-07-24 email_templates values.
  win_start text := '2026-08-04 00:00:00';
  -- Set once 0004 exists, so rows it already repaired are not re-flagged.
  has_fix_log boolean := EXISTS (SELECT 1 FROM information_schema.tables
    WHERE table_schema='backup_ist_shift' AND table_name='straggler_fix_log');
  ts_re text := '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
  -- The instant 0003 committed, expressed in IST. See the header for why this is
  -- NOT read from the app_settings marker (psql wrote that marker in UTC).
  cutoff text := '2026-08-04 12:15:53';
BEGIN
  FOR i IN 1 .. array_length(pairs, 1) LOOP
    t := pairs[i][1]; c := pairs[i][2];

    -- Skip anything that is not actually there, so one missing table cannot
    -- abort the whole report.
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema='public' AND table_name=t AND column_name=c) THEN
      INSERT INTO straggler_report VALUES (t,c,pk,NULL,NULL,NULL,'no such column');
      CONTINUE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                   WHERE table_schema='backup_ist_shift' AND table_name=t) THEN
      INSERT INTO straggler_report VALUES (t,c,NULL,NULL,NULL,NULL,'no backup snapshot');
      CONTINUE;
    END IF;

    -- Real primary key of the LIVE table, in column order. CREATE TABLE AS does
    -- not copy constraints, so the backup tables carry no PK of their own — the
    -- live definition is the only place to read it from.
    SELECT string_agg(a.attname, '+' ORDER BY k.ord)
      INTO pk
      FROM pg_constraint ct
      CROSS JOIN LATERAL unnest(ct.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = ct.conrelid AND a.attnum = k.attnum
     WHERE ct.contype = 'p' AND ct.conrelid = ('public.' || quote_ident(t))::regclass;

    IF pk IS NULL THEN
      INSERT INTO straggler_report VALUES (t,c,NULL,NULL,NULL,NULL,'table has no primary key');
      CONTINUE;
    END IF;
    -- Composite keys are handled by pairing every PK column to itself across the
    -- two schemas, so no table needs a special case here.
    SELECT string_agg('b.' || quote_ident(x) || ' = p.' || quote_ident(x), ' AND '),
           string_agg('p.' || quote_ident(x) || '::text', ' || ''+'' || ')
      INTO join_on, pk_expr
      FROM unnest(string_to_array(pk, '+')) AS x;

    EXECUTE format($q$
      INSERT INTO straggler_report
      SELECT %1$L, %2$L, %6$L, count(*), min(p.%2$I), max(p.%2$I), NULL
      FROM public.%1$I p
      LEFT JOIN backup_ist_shift.%1$I b ON %3$s
      WHERE p.%2$I ~ %4$L
        AND p.%2$I >= %8$L AND p.%2$I < %5$L
        AND (
              b.%7$I IS NULL                                        -- inserted after 0003
           OR b.%2$I IS NULL                                        -- was NULL, filled in after 0003
           OR p.%2$I::timestamp <> b.%2$I::timestamp + interval '5 hours 30 minutes'
         )
        AND (NOT %9$L::boolean OR NOT EXISTS (
              SELECT 1 FROM backup_ist_shift.straggler_fix_log f
               WHERE f.tbl = %1$L AND f.col = %2$L AND f.pk_text = %10$s
                 AND f.new_value = p.%2$I))
    $q$, t, c, join_on, ts_re, cutoff, pk, split_part(pk, '+', 1),
         win_start, has_fix_log, pk_expr);
  END LOOP;
END
$detect$;

\echo ''
\echo '=== Columns still carrying UTC-stamped rows ==='
SELECT tbl, col, utc_rows, first_seen, last_seen
FROM straggler_report
WHERE COALESCE(utc_rows,0) > 0
ORDER BY utc_rows DESC, tbl, col;

\echo ''
\echo '=== Totals ==='
SELECT COALESCE(sum(utc_rows),0) AS total_utc_rows,
       count(*) FILTER (WHERE COALESCE(utc_rows,0) > 0) AS affected_columns,
       count(*) FILTER (WHERE note IS NOT NULL) AS skipped_columns
FROM straggler_report;

\echo ''
\echo '=== Skipped (nothing to compare against) ==='
SELECT tbl, col, note FROM straggler_report WHERE note IS NOT NULL ORDER BY tbl, col;

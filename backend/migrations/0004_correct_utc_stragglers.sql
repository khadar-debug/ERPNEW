-- 0004 — correct the timestamps the live instance wrote in UTC after 0003 ran.
--
-- ── WHY THESE ROWS EXIST ─────────────────────────────────────────────────────
-- 0003 converted every machine timestamp in this database from UTC to IST. What
-- was not known when it ran is that the database is SHARED: a second deployment
-- (hub.rooman.com:/home/ubuntu/rooman-erp, pm2 "rooman-erp") runs against this
-- same RDS instance. It was still executing the pre-0003 code, so for the ~20
-- minutes between 0003 committing and that instance being redeployed it kept
-- stamping new rows with UTC now() — 5h30m behind the IST rows around them.
--
-- The instance has since been redeployed with db-adapter.js pinning the pool to
-- Asia/Kolkata (verified afterwards: the deployed adapter reports
-- current_setting('timezone') = Asia/Kolkata). So this window is CLOSED and
-- cannot grow. This migration repairs the rows written inside it.
--
-- ── HOW A ROW IS IDENTIFIED, AND WHY EACH TEST IS NEEDED ──────────────────────
-- backup_ist_shift.<table> is the full-row snapshot 0003 took immediately before
-- it changed anything, so it is the only trustworthy reference. Three conditions
-- must ALL hold, and dropping any one of them causes a wrong shift:
--
--   1. the value is a 19-char 'YYYY-MM-DD HH24:MI:SS' machine timestamp
--      -> business dates (10 chars) and ISO-with-Z values can never be touched.
--
--   2. it falls in [2026-08-04 00:00:00, 2026-08-04 12:15:53)
--      12:15:53 IST is when 0003 committed. No correct IST stamp written after
--      that instant can read earlier than it, so anything post-0003 inside this
--      window is 5h30m behind. The lower bound matters too: it excludes the two
--      email_templates rows that 0003 normalised from ISO-with-Z (2026-07-24
--      15:48:35). Those are CORRECT — they differ from backup+5:30 only by the
--      milliseconds the format drops, so test 3 alone would flag them falsely.
--
--   3. the row is absent from the snapshot, or its value is not exactly
--      snapshot+5:30
--      -> rows 0003 legitimately shifted into this same window are excluded,
--         because for those current = snapshot + 5:30 precisely.
--
-- Rows written after the redeploy are correct IST (>= 12:36) and fall outside
-- test 2, so re-running this after more traffic cannot corrupt them. The guard
-- below still prevents a second application.
--
-- ── SEQUENCING ───────────────────────────────────────────────────────────────
-- Unlike 0003 this does NOT require downtime. It only touches rows inside a
-- closed past window, and no running code writes into that window any more.
--
-- Rollback is exact: every change is logged with its old value to
-- backup_ist_shift.straggler_fix_log, and the -- down: section replays it.

BEGIN;

-- psql connects DIRECTLY and never receives the `options: -c timezone=...` that
-- db-adapter.js puts in the pool's startup packet, so a psql session defaults to
-- the server's UTC. That is precisely how 0003 came to stamp its own marker
-- '2026-08-04 06:45:37' — a UTC string sitting in a column of IST values, which
-- then made the first straggler count compare against the wrong cutoff entirely.
-- Pin it here so every now() below, including fixed_at and this migration's own
-- marker, is written in the same timezone as the data it describes.
SET TIME ZONE 'Asia/Kolkata';

-- Guard 1: 0003 must have run, or the premise of this migration does not hold.
DO $guard_prereq$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'timestamps_shifted_to_ist') THEN
    RAISE EXCEPTION '0003 has not been applied — 0004 corrects rows that only 0003 can create. Aborting.';
  END IF;
END
$guard_prereq$;

-- Guard 2: never twice. A second pass would add another 5:30 to rows that are
-- already right, and test 3 would no longer exclude them.
DO $guard_once$
BEGIN
  IF EXISTS (SELECT 1 FROM app_settings WHERE key = 'utc_stragglers_corrected') THEN
    RAISE EXCEPTION '0004 has already been applied (app_settings.utc_stragglers_corrected). Aborting.';
  END IF;
END
$guard_once$;

-- Per-row change log: the rollback reference, and the record of exactly what was
-- touched. pk_text holds the primary key rendered as text (composite keys joined
-- with '+') so one table serves every shape of key.
CREATE TABLE IF NOT EXISTS backup_ist_shift.straggler_fix_log (
  id         bigserial PRIMARY KEY,
  tbl        text NOT NULL,
  pk_cols    text NOT NULL,
  pk_text    text NOT NULL,
  col        text NOT NULL,
  old_value  text,
  new_value  text,
  fixed_at   text NOT NULL
);

DO $fix$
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
  t text; c text; pk text; join_on text; pk_expr text; i int; n bigint; total bigint := 0;
  ts_re     text := '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
  win_start text := '2026-08-04 00:00:00';
  win_end   text := '2026-08-04 12:15:53';  -- the instant 0003 committed, in IST
BEGIN
  FOR i IN 1 .. array_length(pairs, 1) LOOP
    t := pairs[i][1]; c := pairs[i][2];

    CONTINUE WHEN NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema='public' AND table_name=t AND column_name=c);
    CONTINUE WHEN NOT EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema='backup_ist_shift' AND table_name=t);

    -- Join key read from the LIVE table's real PRIMARY KEY. CREATE TABLE AS did
    -- not copy constraints to the snapshot, and assuming "id" is wrong for
    -- app_settings, role_settings, escalation_*, call_agents and friends.
    SELECT string_agg(a.attname, '+' ORDER BY k.ord) INTO pk
      FROM pg_constraint ct
      CROSS JOIN LATERAL unnest(ct.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_attribute a ON a.attrelid = ct.conrelid AND a.attnum = k.attnum
     WHERE ct.contype = 'p' AND ct.conrelid = ('public.' || quote_ident(t))::regclass;
    CONTINUE WHEN pk IS NULL;

    SELECT string_agg('b.' || quote_ident(x) || ' = p.' || quote_ident(x), ' AND '),
           string_agg('p.' || quote_ident(x) || '::text', ' || ''+'' || ')
      INTO join_on, pk_expr
      FROM unnest(string_to_array(pk, '+')) AS x;

    EXECUTE format($q$
      WITH targets AS (
        SELECT %8$s AS pk_text, p.ctid, p.%2$I AS old_value
          FROM public.%1$I p
          LEFT JOIN backup_ist_shift.%1$I b ON %3$s
         WHERE p.%2$I ~ %4$L
           AND p.%2$I >= %5$L AND p.%2$I < %6$L
           AND ( b.%7$I IS NULL
              OR b.%2$I IS NULL
              OR p.%2$I::timestamp <> b.%2$I::timestamp + interval '5 hours 30 minutes' )
      ), upd AS (
        UPDATE public.%1$I p
           SET %2$I = to_char(p.%2$I::timestamp + interval '5 hours 30 minutes',
                              'YYYY-MM-DD HH24:MI:SS')
          FROM targets tg
         WHERE p.ctid = tg.ctid
        RETURNING tg.pk_text, tg.old_value, p.%2$I AS new_value
      )
      INSERT INTO backup_ist_shift.straggler_fix_log
             (tbl, pk_cols, pk_text, col, old_value, new_value, fixed_at)
      SELECT %1$L, %9$L, upd.pk_text, %2$L, upd.old_value, upd.new_value,
             to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
        FROM upd
    $q$, t, c, join_on, ts_re, win_start, win_end,
         split_part(pk, '+', 1), pk_expr, pk);

    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN
      RAISE NOTICE 'corrected % row(s): %.%', n, t, c;
      total := total + n;
    END IF;
  END LOOP;
  RAISE NOTICE '0004 corrected % timestamp value(s) in total', total;
END
$fix$;

-- The 0003 marker's own VALUE is a UTC string too: psql wrote it, and psql
-- connects directly without the pool's `options: -c timezone=...`, so it never
-- saw Asia/Kolkata. Its updated_at is repaired by the loop above; the text it
-- stores is repaired here so the recorded migration time reads as IST like
-- everything else. Guarded on the exact known value so a re-run cannot shift it
-- twice.
UPDATE app_settings
   SET value = '2026-08-04 12:15:37'
 WHERE key = 'timestamps_shifted_to_ist'
   AND value = '2026-08-04 06:45:37';

INSERT INTO app_settings (key, value, updated_at)
VALUES ('utc_stragglers_corrected',
        to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
        to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at;

COMMIT;


-- down:
-- Replays backup_ist_shift.straggler_fix_log in reverse, restoring each logged
-- old_value. This is exact rather than a blanket -5:30, so it cannot disturb a
-- row this migration did not touch.
--
-- BEGIN;
--
-- DO $undo$
-- DECLARE
--   r record; pk_cols text[]; where_sql text; i int;
-- BEGIN
--   FOR r IN SELECT * FROM backup_ist_shift.straggler_fix_log ORDER BY id DESC LOOP
--     pk_cols := string_to_array(r.pk_cols, '+');
--     -- Rebuild the WHERE from the stored key columns and their '+'-joined values,
--     -- pairing them positionally.
--     SELECT string_agg(quote_ident(pk_cols[i]) || ' = '
--                       || quote_literal(split_part(r.pk_text, '+', i)), ' AND ')
--       INTO where_sql
--       FROM generate_subscripts(pk_cols, 1) AS i;
--     EXECUTE format('UPDATE public.%I SET %I = %L WHERE %s AND %I = %L',
--                    r.tbl, r.col, r.old_value, where_sql, r.col, r.new_value);
--   END LOOP;
-- END
-- $undo$;
--
-- UPDATE app_settings SET value = '2026-08-04 06:45:37'
--  WHERE key = 'timestamps_shifted_to_ist' AND value = '2026-08-04 12:15:37';
-- DELETE FROM app_settings WHERE key = 'utc_stragglers_corrected';
-- DROP TABLE backup_ist_shift.straggler_fix_log;
--
-- COMMIT;

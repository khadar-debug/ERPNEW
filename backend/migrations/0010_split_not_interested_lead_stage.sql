-- 0010 — "Not Interested" becomes a lead stage of its own
--
-- WHY THIS EXISTS
-- leads.stage has only ever allowed four values: enquiry, lead, hot-lead, converted. The
-- Leads screen then LABELLED 'enquiry' as "Not Interested" — in the stage badge, the pipeline
-- board and every stage dropdown. But 'enquiry' is also what every NEW lead is created with:
-- the website enquiry form (routes/enquiry.js), QR/enquiry forms (routes/forms.js), Excel
-- import with a blank Stage column, and the New Lead form, whose stage dropdown pre-selects
-- it. So a lead nobody has called yet and a lead a counsellor has ruled out were stored
-- identically, and both were shown to staff as "Not Interested".
--
-- The Follow-up Due change (2026-09-30) has to hide Not Interested leads. Hiding 'enquiry'
-- would have hidden every untouched new enquiry along with them — the leads that most need a
-- call. So the two meanings are separated:
--
--     enquiry         new / not yet qualified   (open — can be followed up)
--     not-interested  ruled out by a person     (closed — never followed up)
--
-- WHICH EXISTING 'enquiry' LEADS BECOME 'not-interested'
-- Only those with EVIDENCE that a person chose "Not Interested": the lead's most recent
-- stage_change in lead_activities moved it INTO 'enquiry' ("Stage changed: lead → enquiry",
-- written by the lead page's stage dropdown, the Edit form and Mass Update). A lead that
-- merely STARTED as 'enquiry' and was never moved is a new enquiry and stays one.
--
-- The rule is deliberately conservative, and it has two known blind spots, both of which
-- leave a lead as "Enquiry" rather than wrongly closing it:
--   • "Not Interested" chosen in the Log Follow-up form. That route did not log stage changes
--     until this release, so it left no evidence.
--   • A lead CREATED as "Not Interested" (New Lead form or an Excel Stage column). Creation
--     logs no stage change, and it cannot be told apart from the form's default.
-- The asymmetry is the point: a real rejection left as "Enquiry" costs a counsellor one
-- dropdown change; a live enquiry wrongly marked Not Interested silently vanishes from every
-- follow-up list and is never called. tools/preview_0010_lead_stages.sql counts both groups
-- before anything is changed.
--
-- WHAT IT DOES, in one transaction
--   0. Snapshots every lead's (stage, next_contact) into leads_stage_backup_0010 — the down
--      section restores from it. A re-run keeps the FIRST snapshot.
--   1. Normalises spelling variants left by older Excel imports, which lowercased the
--      sheet's text and stored it verbatim if no CHECK stopped it: 'not interested' →
--      'not-interested', 'hot lead' → 'hot-lead', NULL → 'enquiry'.
--   2. STOPS, changing nothing, if any other stage value remains — a person has to decide
--      what an unknown value means.
--   3. Moves 'enquiry' leads whose latest stage change was into 'enquiry' to
--      'not-interested', writing a stage_change activity on each so the lead's own history
--      says why.
--   4. Replaces the stage CHECK with one that allows 'not-interested'. The old CHECK is
--      dropped FIRST — before steps 1–3 — because while it stands, writing the new value is
--      exactly what it forbids; the new CHECK is added last, once every row is valid. All
--      inside the one transaction, so there is no moment another session sees no CHECK.
--      (backend/database.js widens it at boot too, so it may already allow the value.)
--   5. Clears next_contact on Converted and Not Interested leads. Closed leads have no
--      follow-up; every write path now clears it on close, and this brings old rows in line.
--
-- Existing OPEN leads are not given a follow-up date. With no date they show as
-- "Unscheduled" on All Leads and stay off Follow-up Due until a counsellor sets one — a
-- backfill would have made every one of ~680 leads overdue on the same morning.
--
-- APPLY — BEFORE deploying the code that shows the new stage names:
--     psql "$DATABASE_URL" -f backend/migrations/tools/preview_0010_lead_stages.sql  -- read-only
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/migrations/0010_split_not_interested_lead_stage.sql
-- To rehearse, change the final COMMIT to ROLLBACK: the NOTICE lines report exactly what it
-- would have changed, and nothing is kept.
--
-- Re-running is safe: normalised rows are no longer variants, reclassified leads are no
-- longer 'enquiry' (and their newest stage_change now points away from it), the constraint is
-- dropped and re-added, and cleared dates are already NULL.
--
-- Verify with:
--     SELECT stage, COUNT(*) FROM leads GROUP BY stage ORDER BY 2 DESC;
--     SELECT COUNT(*) FROM leads WHERE stage IN ('converted','not-interested')
--        AND next_contact IS NOT NULL;                                   -- expect 0
--     SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'leads_stage_check';

SET TIME ZONE 'Asia/Kolkata';

BEGIN;

-- 0. Snapshot, for the down section. ON CONFLICT keeps the pre-migration values on a re-run.
CREATE TABLE IF NOT EXISTS leads_stage_backup_0010 (
  lead_id      INTEGER PRIMARY KEY,
  stage        TEXT,
  next_contact TEXT,
  backed_up_at TEXT DEFAULT to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
);
INSERT INTO leads_stage_backup_0010 (lead_id, stage, next_contact)
SELECT id, stage, next_contact FROM leads
ON CONFLICT (lead_id) DO NOTHING;

-- 4a. Drop the old stage CHECK first (see header). By definition rather than by name: a
-- database built by another route may have named it differently.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'leads'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) ILIKE '%stage%' LOOP
    EXECUTE format('ALTER TABLE leads DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

DO $$
DECLARE
  n_normalised INTEGER;
  n_moved      INTEGER;
  n_cleared    INTEGER;
  unknown      TEXT;
  dist         TEXT;
BEGIN
  -- 1. Spelling variants → canonical values.
  UPDATE leads SET stage = CASE lower(regexp_replace(trim(COALESCE(stage, '')), '[\s_-]+', ' ', 'g'))
      WHEN ''               THEN 'enquiry'
      WHEN 'enquiry'        THEN 'enquiry'
      WHEN 'new'            THEN 'enquiry'
      WHEN 'lead'           THEN 'lead'
      WHEN 'hot lead'       THEN 'hot-lead'
      WHEN 'converted'      THEN 'converted'
      WHEN 'not interested' THEN 'not-interested'
      ELSE stage END
   WHERE stage IS NULL
      OR stage NOT IN ('enquiry', 'lead', 'hot-lead', 'converted', 'not-interested');
  GET DIAGNOSTICS n_normalised = ROW_COUNT;

  -- 2. Anything still unrecognised needs a human decision. RAISE aborts the transaction.
  SELECT string_agg(DISTINCT quote_literal(stage), ', ') INTO unknown
    FROM leads WHERE stage NOT IN ('enquiry', 'lead', 'hot-lead', 'converted', 'not-interested');
  IF unknown IS NOT NULL THEN
    RAISE EXCEPTION '0010 stopped, nothing changed: unrecognised leads.stage value(s) %. Map them to a stage by hand and re-run.', unknown;
  END IF;

  -- 3. Evidence-based reclassification (see header).
  WITH latest AS (
    SELECT DISTINCT ON (lead_id) lead_id, note
      FROM lead_activities
     WHERE type = 'stage_change'
     ORDER BY lead_id, id DESC
  ), moved AS (
    UPDATE leads l SET stage = 'not-interested'
      FROM latest
     WHERE latest.lead_id = l.id
       AND l.stage = 'enquiry'
       AND latest.note ~ '→ enquiry( \(bulk\))?$'
    RETURNING l.id
  )
  INSERT INTO lead_activities (lead_id, type, note, created_by)
  SELECT id, 'stage_change',
         'Stage changed: enquiry → not-interested (migration 0010: this lead was marked "Not Interested", which is now its own stage)',
         NULL
    FROM moved;
  GET DIAGNOSTICS n_moved = ROW_COUNT;

  -- 5. Closed leads carry no follow-up date.
  UPDATE leads SET next_contact = NULL
   WHERE stage IN ('converted', 'not-interested') AND next_contact IS NOT NULL;
  GET DIAGNOSTICS n_cleared = ROW_COUNT;

  SELECT string_agg(stage || '=' || c, ', ' ORDER BY c DESC) INTO dist
    FROM (SELECT stage, COUNT(*) AS c FROM leads GROUP BY stage) s;
  RAISE NOTICE '0010: % stage spelling(s) normalised', n_normalised;
  RAISE NOTICE '0010: % lead(s) moved enquiry → not-interested', n_moved;
  RAISE NOTICE '0010: % follow-up date(s) cleared on closed leads', n_cleared;
  RAISE NOTICE '0010: stages now: %', dist;
END $$;

-- 4b. The new CHECK, under a known name. Every row now holds one of the five values, so it
-- validates.
ALTER TABLE leads ADD CONSTRAINT leads_stage_check
  CHECK (stage IN ('enquiry', 'lead', 'hot-lead', 'converted', 'not-interested'));

COMMIT;

-- down: restores every lead's stage and next follow-up date as they were before 0010 was
-- first applied, and the four-value constraint. Two things it cannot undo on its own:
--   • leads CREATED after 0010 may already be 'not-interested'. The old constraint has no
--     such value, so they are folded back into 'enquiry' — the old meaning of that label.
--   • follow-ups logged after 0010 changed next_contact legitimately; restoring the snapshot
--     overwrites those dates with the pre-0010 ones. If that matters by then, restrict the
--     restoring UPDATE to leads whose current values still match what 0010 left.
--
--   BEGIN;
--   ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_stage_check;
--   UPDATE leads l SET stage = b.stage, next_contact = b.next_contact
--     FROM leads_stage_backup_0010 b WHERE b.lead_id = l.id;
--   UPDATE leads SET stage = 'enquiry' WHERE stage = 'not-interested';
--   DELETE FROM lead_activities WHERE note LIKE '%(migration 0010:%';
--   ALTER TABLE leads ADD CONSTRAINT leads_stage_check
--     CHECK (stage IN ('enquiry', 'lead', 'hot-lead', 'converted')) NOT VALID;
--   COMMIT;
--
-- NOT VALID because the snapshot may hold pre-0010 spelling variants that the old
-- constraint would reject. Once satisfied the migration is staying, the backup table can go:
--   DROP TABLE leads_stage_backup_0010;

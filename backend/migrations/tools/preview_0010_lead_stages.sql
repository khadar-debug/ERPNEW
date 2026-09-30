-- READ-ONLY preview of migration 0010 (split "Not Interested" out of 'enquiry').
-- Changes nothing. Run it before 0010 to see what 0010 will do:
--     psql "$DATABASE_URL" -f backend/migrations/tools/preview_0010_lead_stages.sql

-- Current stage distribution, spelling variants included.
SELECT stage, COUNT(*) AS leads FROM leads GROUP BY stage ORDER BY 2 DESC;

-- What 0010 does to each 'enquiry' lead:
--   will_become_not_interested  latest stage change moved it INTO 'enquiry' → a person chose it
--   stays_enquiry_contacted     never moved into 'enquiry', but has follow-up/contact history —
--                               the ambiguous group: some may be real rejections made through
--                               the Log Follow-up form, which left no stage-change evidence
--   stays_enquiry_untouched     no stage change and no contact — genuinely new enquiries
WITH latest AS (
  SELECT DISTINCT ON (lead_id) lead_id, note
    FROM lead_activities WHERE type = 'stage_change'
   ORDER BY lead_id, id DESC
), contacted AS (
  SELECT DISTINCT lead_id FROM lead_activities
   WHERE type IN ('followup', 'call', 'sms', 'whatsapp', 'email')
)
SELECT
  COUNT(*) FILTER (WHERE latest.note ~ '→ enquiry( \(bulk\))?$')                                   AS will_become_not_interested,
  COUNT(*) FILTER (WHERE NOT COALESCE(latest.note ~ '→ enquiry( \(bulk\))?$', false) AND c.lead_id IS NOT NULL) AS stays_enquiry_contacted,
  COUNT(*) FILTER (WHERE NOT COALESCE(latest.note ~ '→ enquiry( \(bulk\))?$', false) AND c.lead_id IS NULL)     AS stays_enquiry_untouched
FROM leads l
LEFT JOIN latest    ON latest.lead_id = l.id
LEFT JOIN contacted c ON c.lead_id    = l.id
WHERE l.stage = 'enquiry';

-- Closed leads whose follow-up date 0010 will clear.
SELECT stage, COUNT(*) AS dates_to_clear
  FROM leads
 WHERE lower(regexp_replace(trim(COALESCE(stage, '')), '[\s_-]+', ' ', 'g')) IN ('converted', 'not interested')
   AND next_contact IS NOT NULL
 GROUP BY stage;

-- Open leads with and without a follow-up date, counted BEFORE 0010 reclassifies anything
-- (so it still includes leads about to become Not Interested). The first group is what the new
-- Follow-up Due tab will list; the second shows as "Unscheduled" on All Leads.
SELECT
  COUNT(*) FILTER (WHERE next_contact IS NOT NULL AND trim(next_contact) <> '') AS open_with_followup_date,
  COUNT(*) FILTER (WHERE next_contact IS NULL OR trim(next_contact) = '')       AS open_unscheduled
FROM leads
WHERE stage NOT IN ('converted', 'not-interested', 'not interested');

-- The constraint as it stands.
SELECT conname, pg_get_constraintdef(oid) AS definition
  FROM pg_constraint WHERE conrelid = 'leads'::regclass AND contype = 'c';

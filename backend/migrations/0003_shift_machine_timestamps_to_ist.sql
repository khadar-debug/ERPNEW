-- 0003_shift_machine_timestamps_to_ist.sql
--
-- WHY
-- ---
-- Rooman runs entirely in India, but this database's session timezone was UTC.
-- Roughly 97 places stamp rows with `to_char(now(), 'YYYY-MM-DD HH24:MI:SS')` into
-- plain TEXT columns that carry no timezone marker, and the UI prints those strings
-- verbatim. The result: every machine-written timestamp was 5h30m behind Indian
-- time. It showed up in the Settings -> Audit Log, which read 06:34 while the wall
-- clock in Bengaluru said 12:04, and it also skewed the date-range filters on the
-- Audit Log and Sent Mails, because a user picking "today" was matching UTC days.
--
-- `backend/db-adapter.js` now pins the connection timezone to Asia/Kolkata, so
-- everything written from here on is Indian time. This migration brings the rows
-- that already exist onto the same footing, so the column has one meaning
-- throughout and comparisons across old and new rows stay valid.
--
-- WHAT IS AND IS NOT TOUCHED
-- --------------------------
-- Only machine-written instants are shifted: every TEXT column ending in `_at`,
-- plus `users.last_login`. The naming boundary in this schema happens to be exact
-- and worth stating, because it is what makes this migration safe:
--
--   `_at` / last_login  -> stamped by now(), stored 'YYYY-MM-DD HH:MM:SS'  -> SHIFTED
--   `_date` / `date`    -> business dates a human chose (admission_date,
--                          due_date, paid_date, invoice_date, sessions.date,
--                          start_date, ...) stored 'YYYY-MM-DD'            -> UNTOUCHED
--   start_time/end_time -> class times of day, stored 'HH:MM'              -> UNTOUCHED
--   users.locked_until  -> full ISO-8601 with 'Z', and it is compared as a real
--                          Date object in auth.js, so it is already correct -> UNTOUCHED
--
-- Every UPDATE is additionally fenced by a regex that matches only a complete
-- 'YYYY-MM-DD HH:MM:SS' value. A date-only or 'HH:MM' value therefore cannot be
-- altered even if one were to appear in an `_at` column by accident.
--
-- IMPORTANT: sequencing
-- ---------------------
-- Stop the app, run this, then start the app on the new code. Running it while the
-- old (UTC-writing) code is live leaves rows written afterwards un-shifted; running
-- it after the new (IST-writing) code is live would shift fresh IST rows a second
-- time. The guard below stops a repeat run, but it cannot detect that hazard.
--
--   psql "$DATABASE_URL" -f backend/migrations/0003_shift_machine_timestamps_to_ist.sql
--
-- Safe to run inside one transaction: it is ~12 MB of data and finishes instantly.

BEGIN;

-- Refuse to run twice. Shifting an already-shifted database would put every
-- timestamp 11 hours ahead, and nothing in the data itself would reveal that.
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM app_settings WHERE key = 'timestamps_shifted_to_ist') THEN
    RAISE EXCEPTION
      'Already applied at % - refusing to shift timestamps twice.',
      (SELECT value FROM app_settings WHERE key = 'timestamps_shifted_to_ist');
  END IF;
END
$guard$;

-- Full copies of every affected table, so the down section can restore exact
-- previous values rather than trusting that -5h30m is a true inverse. Drop the
-- schema once you are satisfied (see the end of this file).
CREATE SCHEMA IF NOT EXISTS backup_ist_shift;

CREATE TABLE backup_ist_shift.app_settings AS SELECT * FROM public.app_settings;
CREATE TABLE backup_ist_shift.approval_requests AS SELECT * FROM public.approval_requests;
CREATE TABLE backup_ist_shift.attendance AS SELECT * FROM public.attendance;
CREATE TABLE backup_ist_shift.audit_logs AS SELECT * FROM public.audit_logs;
CREATE TABLE backup_ist_shift.call_agents AS SELECT * FROM public.call_agents;
CREATE TABLE backup_ist_shift.call_virtual_numbers AS SELECT * FROM public.call_virtual_numbers;
CREATE TABLE backup_ist_shift.custom_roles AS SELECT * FROM public.custom_roles;
CREATE TABLE backup_ist_shift.email_templates AS SELECT * FROM public.email_templates;
CREATE TABLE backup_ist_shift.email_tracking AS SELECT * FROM public.email_tracking;
CREATE TABLE backup_ist_shift.escalation_ladders AS SELECT * FROM public.escalation_ladders;
CREATE TABLE backup_ist_shift.escalation_settings AS SELECT * FROM public.escalation_settings;
CREATE TABLE backup_ist_shift.external_ticket_attachments AS SELECT * FROM public.external_ticket_attachments;
CREATE TABLE backup_ist_shift.external_ticket_emails AS SELECT * FROM public.external_ticket_emails;
CREATE TABLE backup_ist_shift.external_tickets AS SELECT * FROM public.external_tickets;
CREATE TABLE backup_ist_shift.holidays AS SELECT * FROM public.holidays;
CREATE TABLE backup_ist_shift.installments AS SELECT * FROM public.installments;
CREATE TABLE backup_ist_shift.invoices AS SELECT * FROM public.invoices;
CREATE TABLE backup_ist_shift.lead_activities AS SELECT * FROM public.lead_activities;
CREATE TABLE backup_ist_shift.lead_custom_fields AS SELECT * FROM public.lead_custom_fields;
CREATE TABLE backup_ist_shift.leads AS SELECT * FROM public.leads;
CREATE TABLE backup_ist_shift.leaves AS SELECT * FROM public.leaves;
CREATE TABLE backup_ist_shift.modules AS SELECT * FROM public.modules;
CREATE TABLE backup_ist_shift.notification_templates AS SELECT * FROM public.notification_templates;
CREATE TABLE backup_ist_shift.role_settings AS SELECT * FROM public.role_settings;
CREATE TABLE backup_ist_shift.sent_emails AS SELECT * FROM public.sent_emails;
CREATE TABLE backup_ist_shift.student_notes AS SELECT * FROM public.student_notes;
CREATE TABLE backup_ist_shift.submissions AS SELECT * FROM public.submissions;
CREATE TABLE backup_ist_shift.syllabus_module_files AS SELECT * FROM public.syllabus_module_files;
CREATE TABLE backup_ist_shift.syllabus_modules AS SELECT * FROM public.syllabus_modules;
CREATE TABLE backup_ist_shift.ticket_attachments AS SELECT * FROM public.ticket_attachments;
CREATE TABLE backup_ist_shift.ticket_escalations AS SELECT * FROM public.ticket_escalations;
CREATE TABLE backup_ist_shift.ticket_followups AS SELECT * FROM public.ticket_followups;
CREATE TABLE backup_ist_shift.tickets AS SELECT * FROM public.tickets;
CREATE TABLE backup_ist_shift.user_documents AS SELECT * FROM public.user_documents;
CREATE TABLE backup_ist_shift.users AS SELECT * FROM public.users;

-- ── the shift: UTC instant -> the same instant expressed in Indian time ──────
UPDATE public.app_settings SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.approval_requests SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.approval_requests SET decided_at = to_char((decided_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE decided_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.attendance SET marked_at = to_char((marked_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE marked_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.audit_logs SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.call_agents SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.call_virtual_numbers SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.custom_roles SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_templates SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_templates SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_tracking SET first_clicked_at = to_char((first_clicked_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE first_clicked_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_tracking SET first_opened_at = to_char((first_opened_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE first_opened_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_tracking SET last_clicked_at = to_char((last_clicked_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE last_clicked_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_tracking SET last_opened_at = to_char((last_opened_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE last_opened_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.email_tracking SET sent_at = to_char((sent_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE sent_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.escalation_ladders SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.escalation_settings SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.external_ticket_attachments SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.external_ticket_emails SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.external_tickets SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.external_tickets SET last_emailed_at = to_char((last_emailed_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE last_emailed_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.holidays SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.installments SET cancelled_at = to_char((cancelled_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE cancelled_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.installments SET refunded_at = to_char((refunded_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE refunded_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.invoices SET cancelled_at = to_char((cancelled_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE cancelled_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.invoices SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.lead_activities SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.lead_custom_fields SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.leads SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.leads SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.leaves SET applied_at = to_char((applied_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE applied_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.leaves SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.modules SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.notification_templates SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.role_settings SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.sent_emails SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.student_notes SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.submissions SET graded_at = to_char((graded_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE graded_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.submissions SET submitted_at = to_char((submitted_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE submitted_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.syllabus_module_files SET uploaded_at = to_char((uploaded_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE uploaded_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.syllabus_modules SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.ticket_attachments SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.ticket_escalations SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.ticket_followups SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.tickets SET closed_at = to_char((closed_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE closed_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.tickets SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.tickets SET due_at = to_char((due_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE due_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.tickets SET last_response_at = to_char((last_response_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE last_response_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.tickets SET resolved_at = to_char((resolved_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE resolved_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.tickets SET updated_at = to_char((updated_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.user_documents SET uploaded_at = to_char((uploaded_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE uploaded_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.users SET created_at = to_char((created_at::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';
UPDATE public.users SET last_login = to_char((last_login::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata',
                       'YYYY-MM-DD HH24:MI:SS')
  WHERE last_login ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$';

-- Two rows in email_templates were written with JavaScript's
-- `new Date().toISOString()`, so they hold a 24-character ISO-8601 value with a 'Z'
-- suffix ('2026-07-24T10:18:35.726Z') instead of this schema's usual format. That
-- value is explicitly UTC, so it was never ambiguous - but it was still displayed
-- as UTC and it sorts differently from every neighbouring row. Convert to Indian
-- time AND normalise to the standard format, in one statement. The code that wrote
-- them (routes/email-templates.js, routes/settings.js) now calls nowIST() instead.
UPDATE public.email_templates SET created_at = to_char((created_at::timestamptz) AT TIME ZONE 'Asia/Kolkata',
       'YYYY-MM-DD HH24:MI:SS')
  WHERE created_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';
UPDATE public.email_templates SET updated_at = to_char((updated_at::timestamptz) AT TIME ZONE 'Asia/Kolkata',
       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';
UPDATE public.notification_templates SET updated_at = to_char((updated_at::timestamptz) AT TIME ZONE 'Asia/Kolkata',
       'YYYY-MM-DD HH24:MI:SS')
  WHERE updated_at ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';

-- Marker read by the guard above. Also a record, in the data itself, of when the
-- meaning of every `_at` column changed - useful when reading old exports.
INSERT INTO app_settings (key, value)
VALUES ('timestamps_shifted_to_ist', to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
ON CONFLICT (key) DO NOTHING;

COMMIT;

-- Verify (should print Indian wall-clock time, and no row older than the shift):
--   SELECT max(created_at) FROM audit_logs;
--   SELECT current_setting('TimeZone');
--
-- Once you are confident, reclaim the backup space:
--   DROP SCHEMA backup_ist_shift CASCADE;


-- down: restore the pre-shift values from backup_ist_shift.
--
-- This restores only rows that existed when the migration ran, matched on primary
-- key. Rows created afterwards are left alone deliberately: they were written by
-- the new code and are already correct Indian time, so subtracting 5h30m from them
-- would introduce the very bug this migration removes.
--
-- Reverting the data WITHOUT also reverting `backend/db-adapter.js` will leave you
-- with UTC history and IST new rows in the same column. Revert both together.
--
-- BEGIN;
--   UPDATE public.app_settings t SET updated_at = b.updated_at
--     FROM backup_ist_shift.app_settings b WHERE t.key = b.key;
--   UPDATE public.approval_requests t SET created_at = b.created_at, decided_at = b.decided_at
--     FROM backup_ist_shift.approval_requests b WHERE t.id = b.id;
--   UPDATE public.attendance t SET marked_at = b.marked_at
--     FROM backup_ist_shift.attendance b WHERE t.id = b.id;
--   UPDATE public.audit_logs t SET created_at = b.created_at
--     FROM backup_ist_shift.audit_logs b WHERE t.id = b.id;
--   UPDATE public.call_agents t SET updated_at = b.updated_at
--     FROM backup_ist_shift.call_agents b WHERE t.user_id = b.user_id;
--   UPDATE public.call_virtual_numbers t SET created_at = b.created_at
--     FROM backup_ist_shift.call_virtual_numbers b WHERE t.id = b.id;
--   UPDATE public.custom_roles t SET created_at = b.created_at
--     FROM backup_ist_shift.custom_roles b WHERE t.id = b.id;
--   UPDATE public.email_templates t SET created_at = b.created_at, updated_at = b.updated_at
--     FROM backup_ist_shift.email_templates b WHERE t.id = b.id;
--   UPDATE public.email_tracking t SET first_clicked_at = b.first_clicked_at, first_opened_at = b.first_opened_at, last_clicked_at = b.last_clicked_at, last_opened_at = b.last_opened_at, sent_at = b.sent_at
--     FROM backup_ist_shift.email_tracking b WHERE t.id = b.id;
--   UPDATE public.escalation_ladders t SET updated_at = b.updated_at
--     FROM backup_ist_shift.escalation_ladders b WHERE t.raiser_role = b.raiser_role;
--   UPDATE public.escalation_settings t SET updated_at = b.updated_at
--     FROM backup_ist_shift.escalation_settings b WHERE t.scope_key = b.scope_key;
--   UPDATE public.external_ticket_attachments t SET created_at = b.created_at
--     FROM backup_ist_shift.external_ticket_attachments b WHERE t.id = b.id;
--   UPDATE public.external_ticket_emails t SET created_at = b.created_at
--     FROM backup_ist_shift.external_ticket_emails b WHERE t.id = b.id;
--   UPDATE public.external_tickets t SET created_at = b.created_at, last_emailed_at = b.last_emailed_at
--     FROM backup_ist_shift.external_tickets b WHERE t.id = b.id;
--   UPDATE public.holidays t SET created_at = b.created_at
--     FROM backup_ist_shift.holidays b WHERE t.id = b.id;
--   UPDATE public.installments t SET cancelled_at = b.cancelled_at, refunded_at = b.refunded_at
--     FROM backup_ist_shift.installments b WHERE t.id = b.id;
--   UPDATE public.invoices t SET cancelled_at = b.cancelled_at, created_at = b.created_at
--     FROM backup_ist_shift.invoices b WHERE t.id = b.id;
--   UPDATE public.lead_activities t SET created_at = b.created_at
--     FROM backup_ist_shift.lead_activities b WHERE t.id = b.id;
--   UPDATE public.lead_custom_fields t SET created_at = b.created_at
--     FROM backup_ist_shift.lead_custom_fields b WHERE t.id = b.id;
--   UPDATE public.leads t SET created_at = b.created_at, updated_at = b.updated_at
--     FROM backup_ist_shift.leads b WHERE t.id = b.id;
--   UPDATE public.leaves t SET applied_at = b.applied_at, updated_at = b.updated_at
--     FROM backup_ist_shift.leaves b WHERE t.id = b.id;
--   UPDATE public.modules t SET created_at = b.created_at
--     FROM backup_ist_shift.modules b WHERE t.id = b.id;
--   UPDATE public.notification_templates t SET updated_at = b.updated_at
--     FROM backup_ist_shift.notification_templates b WHERE t.id = b.id;
--   UPDATE public.role_settings t SET updated_at = b.updated_at
--     FROM backup_ist_shift.role_settings b WHERE t.role = b.role;
--   UPDATE public.sent_emails t SET created_at = b.created_at
--     FROM backup_ist_shift.sent_emails b WHERE t.id = b.id;
--   UPDATE public.student_notes t SET created_at = b.created_at
--     FROM backup_ist_shift.student_notes b WHERE t.id = b.id;
--   UPDATE public.submissions t SET graded_at = b.graded_at, submitted_at = b.submitted_at
--     FROM backup_ist_shift.submissions b WHERE t.id = b.id;
--   UPDATE public.syllabus_module_files t SET uploaded_at = b.uploaded_at
--     FROM backup_ist_shift.syllabus_module_files b WHERE t.id = b.id;
--   UPDATE public.syllabus_modules t SET created_at = b.created_at
--     FROM backup_ist_shift.syllabus_modules b WHERE t.id = b.id;
--   UPDATE public.ticket_attachments t SET created_at = b.created_at
--     FROM backup_ist_shift.ticket_attachments b WHERE t.id = b.id;
--   UPDATE public.ticket_escalations t SET created_at = b.created_at
--     FROM backup_ist_shift.ticket_escalations b WHERE t.id = b.id;
--   UPDATE public.ticket_followups t SET created_at = b.created_at
--     FROM backup_ist_shift.ticket_followups b WHERE t.id = b.id;
--   UPDATE public.tickets t SET closed_at = b.closed_at, created_at = b.created_at, due_at = b.due_at, last_response_at = b.last_response_at, resolved_at = b.resolved_at, updated_at = b.updated_at
--     FROM backup_ist_shift.tickets b WHERE t.id = b.id;
--   UPDATE public.user_documents t SET uploaded_at = b.uploaded_at
--     FROM backup_ist_shift.user_documents b WHERE t.id = b.id;
--   UPDATE public.users t SET created_at = b.created_at, last_login = b.last_login
--     FROM backup_ist_shift.users b WHERE t.id = b.id;
--   DELETE FROM app_settings WHERE key = 'timestamps_shifted_to_ist';
--   DROP SCHEMA backup_ist_shift CASCADE;
-- COMMIT;

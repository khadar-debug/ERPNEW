-- 0001_create_email_tracking
--
-- email_tracking is queried by routes/leads.js and routes/track.js and is
-- created by NO file in this repository. It exists in the production database
-- because someone created it by hand. A database built from database.js alone
-- errors on the first email send and on the first tracking pixel.
--
-- Columns are inferred from the four call sites, which is all the evidence
-- there is:
--   leads.js   INSERT (uuid, lead_id, subject, body, sent_at)
--   leads.js   SELECT ... WHERE lead_id=? ORDER BY sent_at
--   leads.js   SELECT count(*) WHERE substr(sent_at,1,10)=<today>   -- daily quota
--   track.js   UPDATE SET open_count=open_count+1  WHERE uuid=?
--   track.js   UPDATE SET click_count=click_count+1 WHERE uuid=?
--
-- BEFORE APPLYING TO PRODUCTION: dump the existing table and compare. The
-- hand-made version may carry columns no code path touches, and IF NOT EXISTS
-- will silently accept a mismatch rather than reconcile it:
--   pg_dump --schema-only --table=email_tracking "$DATABASE_URL"
--
-- sent_at is TEXT, not timestamptz, to match how the rest of the schema stores
-- time — database.js writes to_char(now(),'YYYY-MM-DD HH24:MI:SS') everywhere,
-- and leads.js does substr(sent_at,1,10) for the daily count, which needs the
-- text form. Correcting that convention is a separate migration for the whole
-- schema, not a change to smuggle in here.

-- up:
CREATE TABLE IF NOT EXISTS email_tracking (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid        TEXT NOT NULL UNIQUE,
  lead_id     INTEGER REFERENCES leads(id) ON DELETE CASCADE,
  subject     TEXT,
  body        TEXT,
  sent_at     TEXT DEFAULT (to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
  open_count  INTEGER NOT NULL DEFAULT 0,
  click_count INTEGER NOT NULL DEFAULT 0
);

-- The tracking pixel looks up by uuid on every open; the lead detail view
-- lists by lead_id; the send quota counts by date prefix.
CREATE INDEX IF NOT EXISTS idx_email_tracking_uuid    ON email_tracking (uuid);
CREATE INDEX IF NOT EXISTS idx_email_tracking_lead    ON email_tracking (lead_id);
CREATE INDEX IF NOT EXISTS idx_email_tracking_sent_at ON email_tracking (sent_at);

-- down:
-- DROP TABLE email_tracking;
-- Left commented deliberately: this table is the only record of what was sent
-- to which lead and whether it was opened. Dropping it destroys that history
-- with no way back. Uncomment only if you have a dump.

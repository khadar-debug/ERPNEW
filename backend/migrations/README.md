# backend/migrations/

One folder, one ordered sequence, for the whole backend. Not per-module — with
a single database and a single deployable, per-module folders would only make
the apply order ambiguous. When a module is eventually extracted into its own
service, its migrations split out with it.

## There is no runner yet

Nothing applies these automatically. `backend/database.js` (1,460 lines, 61
`CREATE TABLE IF NOT EXISTS` statements) still runs at every boot and remains
the way the schema is created. Files here are applied by hand:

```bash
psql "$DATABASE_URL" -f backend/migrations/0001_....sql
```

`src/shared/db/migrator.js` is where the runner goes. Until it exists, treat
this folder as the record of changes `database.js` cannot express — it has no
way to add a column, rename one, or backfill data, which is why every schema
change so far has been made directly against production.

## Naming

`NNNN_verb_subject.sql`, zero-padded, applied in filename order. Include the
`-- down:` section even when it is a comment saying a rollback would lose data.
Knowing that in advance is the point.

## The baseline is not written yet

`0000_baseline.sql` should eventually capture the tables `database.js` creates,
so a fresh database can be built from this folder alone. It is not generated
here because the live schema and `database.js` have already diverged — five
tables are created by `CREATE TABLE IF NOT EXISTS` inside request handlers
rather than at boot:

| Table | Created in |
| ----- | ---------- |
| `user_documents` | `routes/auth.js`, `routes/users.js`, `routes/students.js` — three copies |
| `user_centers` | `routes/users.js` |
| `student_notes` | `routes/students.js` |
| `call_virtual_numbers` | `routes/settings.js` |
| `call_number_users` | `routes/settings.js` |

A baseline written from `database.js` alone would be wrong, and one written by
dumping production would bake in whatever hand-edits are already there. Dump
the live schema, diff it against `database.js`, and reconcile deliberately —
that diff is worth seeing before it is frozen into a file.

## What is in here

Read the header comment of each file for the full reasoning — this list is an
index, not a substitute. "Record" means the change is already in production and
the file exists so the history is not lost; nobody needs to run it again.

| File | What it does | State |
| ---- | ------------ | ----- |
| `0001_create_email_tracking.sql` | `email_tracking`, queried by `routes/leads.js` and `routes/track.js` but created by no file in this repo — it exists in production because someone made it by hand | Record |
| `0002_add_installment_invoice_id_and_sent_emails.sql` | `installments.invoice_id` plus the `sent_emails` log | Record — verified against `sahana-erp-rds` on 2026-08-03 |
| `0003_shift_machine_timestamps_to_ist.sql` | Converts every machine timestamp from UTC to IST; the session timezone was UTC although Rooman runs entirely in India | Record |
| `0004_correct_utc_stragglers.sql` | Fixes rows a second deployment wrote in UTC *after* 0003 had already converted the table — the database is shared | Record |
| `0005_resync_student_fees_from_invoices.sql` | Re-derives `students.total_fee` and the other fee columns from the invoices that actually exist, wherever the stored figures disagree | Record — data backfill |
| `0006_add_manual_discount_reason.sql` | Records *why* an Additional Discount was given; the amount was stored, the justification was not | Record |
| `0007_track_document_sends.sql` | Records when an invoice or receipt actually reached the customer — nothing is emailed automatically, so "sent" needed its own timestamp | Record |
| `0008_receipt_in_place_revisions.sql` | Lets a receipt be corrected in place, keeping its number, retaining the superseded values instead of voiding and reissuing | Record |
| `0009_create_password_resets.sql` | `password_resets` (SHA-256 token hashes, single-use, expiring) behind the "Forgot password?" link and the two `/api/auth` endpoints that serve it | **Also in `database.js`** — see below |
| `0010_split_not_interested_lead_stage.sql` | Makes "Not Interested" its own lead stage (`not-interested`) — it was stored as `enquiry`, the same value every new enquiry gets — moves leads with stage-change evidence into it, and clears follow-up dates on closed leads. Preview first with `tools/preview_0010_lead_stages.sql` | **Pending** — apply by hand before deploying; the constraint half is also in `database.js` |

## 0009 is the first one that applies itself

Every file above 0009 had to be run by hand because `database.js` could not
express it — it adds columns, renames, backfills data. `password_resets` is a
plain new table, so it went into `initDb` as well (`backend/database.js`, with
its two indexes). `initDb` runs before `app.listen` on every boot, including a
production container restart, so the table appears on deploy with nobody
running anything.

That is the pattern to follow for a new table: put it in `database.js` so it
ships with the code, and leave a file here so the reasoning is written down.
It does NOT work for altering or backfilling an existing table — those still
belong here and still have to be applied deliberately.

One hazard worth stating plainly, because it is easy to trip over: the local
`.env` points at the production RDS, so starting the server locally runs
`initDb` against production. A new table in `database.js` reaches the live
database the first time any developer runs `npm start`, long before the code
is merged or deployed.

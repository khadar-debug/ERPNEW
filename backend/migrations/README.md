# backend/migrations/

One folder, one ordered sequence, for the whole backend. Not per-module — with
a single database and a single deployable, per-module folders would only make
the apply order ambiguous. When a module is eventually extracted into its own
service, its migrations split out with it.

## There is no runner yet

Nothing applies these automatically. `backend/database.js` (963 lines of
`CREATE TABLE IF NOT EXISTS`) still runs at every boot and remains the way the
schema is created. Files here are applied by hand:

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

`0000_baseline.sql` should eventually capture the 46 tables `database.js`
creates, so a fresh database can be built from this folder alone. It is not
generated here because the live schema and `database.js` have already diverged
— five tables are created by `CREATE TABLE IF NOT EXISTS` inside request
handlers rather than at boot:

| Table | Created in |
| ----- | ---------- |
| `user_documents` | `routes/auth.js`, `routes/users.js`, `routes/students.js` — three copies |
| `user_centers` | `routes/users.js` |
| `call_virtual_numbers` | `routes/settings.js` |
| `call_number_users` | `routes/settings.js` |

A baseline written from `database.js` alone would be wrong, and one written by
dumping production would bake in whatever hand-edits are already there. Dump
the live schema, diff it against `database.js`, and reconcile deliberately —
that diff is worth seeing before it is frozen into a file.

## 0001

The one table that exists in production but in no file at all. See the
migration for detail.

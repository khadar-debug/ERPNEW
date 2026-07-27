# scheduling

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `batches`, `batch_modules`, `batch_module_trainers`, `sessions`
From: `routes/batches.js` (606), `routes/sessions.js` (173),
`lib/googleMeet.js` (43) — 822 lines

## The hard parts

- `routes/batches.js` touches **18 tables** including live `pg_catalog`
  introspection (`pg_constraint`, `pg_class`, `pg_attribute` at L584-586) to
  discover foreign keys at request time. That query has to go — it is the
  schema asking itself what shape it is, which is what migrations are for.
- Session auto-generation reads `holidays` (org) and trainer availability
  (trainer) and writes `sessions`. That is a genuine cross-module workflow and
  the best early candidate for a domain event rather than a JOIN.
- Google Meet link creation (`lib/googleMeet.js`) is an outbound integration →
  `infrastructure/clients/`.

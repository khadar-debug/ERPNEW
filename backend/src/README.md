# src/ — the target backend structure

**Nothing has moved. The app still runs entirely out of `server.js`, `routes/`,
`lib/` and `middleware/`.** This directory is the destination, not a second
implementation. There is no duplicate code here and there must not be: a
half-migrated backend where two copies of a route both look live is worse than
the flat one we have.

## Why a modular monolith and not 15 services

The target diagram calls for `services/identity-service/`, `services/student-service/`
and thirteen more, each independently deployable with its own schema and its
own database credentials. That end state is reachable, but not in one step, and
the blocker is measurable: **241 JOIN statements** across `routes/`, of which
the most common cross the exact boundaries the split would draw.

```
17×  FROM students s JOIN users        student  ✂  identity
12×  FROM installments i JOIN students finance  ✂  student
 7×  FROM trainers t JOIN users        trainer  ✂  identity
 4×  FROM leads l LEFT JOIN users      crm      ✂  identity
```

Once `students` and `users` sit in separate schemas under separate roles,
`students JOIN users` stops being legal SQL. Each of those becomes a decision —
call the other service, denormalise the column, or build a read projection —
and that is the real migration, not the folder move.

So this layout is deliberately **a strict prefix of the service split, not an
alternative to it**. Every module below has the identical internal shape the
diagram specifies for a service (`api/` → `domain/` → `infrastructure/`, with
its own `backend/migrations/`). When one genuinely needs to scale out, it lifts out
of `src/modules/<name>/` into `services/<name>-service/` unchanged. Nothing
here forecloses the microservices path; it front-loads the part that has to
happen either way and defers the part that costs quarters.

One deployable, one pool, one schema — JOINs keep working while the layering
gets built.

## The rule the structure exists to enforce

```
api/              HTTP only. Parse, authorise, call domain, serialise. No SQL.
domain/           Business rules. No express, no pg, no fetch. Unit-testable.
infrastructure/   Everything touching the outside world. The only place SQL lives.
```

Today all three are interleaved in the same function bodies — 22 routers hold
**668 SQL statements and 617 inline `db.prepare` calls**. `routes/students.js`
alone is 934 lines of HTTP handling, validation, business rules and SQL in the
same scopes. That is what the split is for, and it is why moving a file into
`api/routes/` achieves nothing on its own: the file has to come apart first.

## Module map — all 46 tables owned exactly once

| Module | Tables owned | Comes from | Lines |
| ------ | ------------ | ---------- | ----- |
| `identity` | users, custom_roles, role_permissions, role_settings, user_centers | `routes/auth.js`, `routes/users.js`, `middleware/perm.js`, `middleware/auth.js` | 761 |
| `org` | centers, center_courses, app_settings, holidays, email_templates | `routes/settings.js`, `routes/email-templates.js`, holidays block in `server.js` | 907 |
| `student` | students, enrollments | `routes/students.js` | 934 |
| `catalog` | courses, modules, course_modules, syllabus_modules, syllabus_topics, syllabus_module_files | `routes/syllabus.js`, `syllabus-data.js` | 611 |
| `scheduling` | batches, batch_modules, batch_module_trainers, sessions | `routes/batches.js`, `routes/sessions.js`, `lib/googleMeet.js` | 822 |
| `trainer` | trainers, trainer_modules, leaves | `routes/trainers.js`, `routes/leaves.js` | 457 |
| `attendance` | attendance | `routes/attendance.js`, `lib/attendance-stats.js` | 279 |
| `assessment` | assessments, submissions, certificates | `routes/assessments.js`, `routes/certificates.js` | 276 |
| `finance` | invoices, installments | `routes/fees.js` | 653 |
| `crm` | leads, lead_activities, lead_custom_fields | `routes/leads.js`, `routes/enquiry.js`, `routes/track.js` | 998 |
| `ticketing` | tickets, ticket_attachments, ticket_escalations, ticket_followups, external_tickets, external_ticket_attachments, external_ticket_emails | `routes/tickets.js`, `routes/external-tickets.js` | 550 |
| `workflow` | approval_requests, escalation_ladders, escalation_settings | `routes/approvals.js`, `middleware/ticket-ladder.js` | 216 |
| `notification` | notification_templates | `notifications.js` | 462 |
| `document` | — (stateless) | `pdf-docs.js`, `lib/s3.js` | 412 |
| `reporting` | — (read-only) | `routes/reports.js` | 300 |
| `audit` | audit_logs | `routes/audit.js`, `middleware/audit.js` | 99 |

All 46 `CREATE TABLE` statements in `database.js` are assigned, each to exactly
one owner. Ownership means: **only that module's repositories may write those
tables.** Reads across a boundary are allowed until the service split, then
they become the 241 decisions above.

## Two things this mapping exposed

**Four tables are created inside route handlers at request time.**
`user_documents` (in `auth.js`, `users.js` and `students.js` — three separate
`CREATE TABLE IF NOT EXISTS` for the same table), `user_centers` (`users.js`),
`call_virtual_numbers` and `call_number_users` (`settings.js`). Runtime DDL in
a request path means the schema depends on which endpoint happens to be hit
first. These belong in `backend/migrations/`.

**`email_tracking` is never created anywhere.** `routes/leads.js` and
`routes/track.js` both query it; no file in the repo contains a `CREATE TABLE`
for it. It exists in the production database because someone made it by hand.
A fresh database gets a runtime error on the first email-open pixel. This is
the concrete cost of having no migrations — `database.js` is not a record of
the schema, it is a record of *part* of the schema.

Neither is caused by the restructure and neither is fixed by it. Both are worth
fixing now, where they are.

## What each module directory contains today

`src/modules/audit/` is the **reference shape** — the full canonical tree, empty.
It is the smallest module (99 lines, 1 table, append-only, and its frontend is
already migrated), which makes it the right first move. It is to the backend
what `apps/web/src/features/leaves/` is to the frontend: copy this shape.

Every other module is a directory with a README naming its tables, its source
files, and the specific thing that makes it hard. They are intentionally not
pre-filled with empty `api/domain/infrastructure` trees — 15 modules × 12
folders is 180 empty directories that would document nothing and rot.

`src/shared/` is the in-repo equivalent of the diagram's `packages/*-kit`,
holding what every module needs: the express factory, the error handler that
fixes the **211** `error: e.message` leaks, the pool and unit-of-work that
replace `db-adapter.js`, and config validation.

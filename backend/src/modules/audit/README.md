# audit — reference module

**Empty. Nothing has moved here.** This is the canonical shape every other
module copies, the backend counterpart to `apps/web/src/features/leaves/`.

Audit was chosen to go first because it is the smallest thing with a real
boundary: 99 lines, one table, append-only, no foreign keys out, and its
frontend is already migrated (`features/audit`, `/app/audit`). If the layering
is wrong, it costs a day to find out here instead of a month in `student`.

## Source

| From | Lines | Becomes |
| ---- | ----- | ------- |
| `routes/audit.js` | 32 | `api/routes/` + `api/controllers/` + `infrastructure/repositories/` |
| `middleware/audit.js` | 67 | `domain/services/` + `infrastructure/publishers/` |

Owns `audit_logs`. Writes it and nothing else; reads nothing else.

## The shape

```
api/                    HTTP only — no SQL, no business rules
├── routes/             path → controller. Declarative, no logic.
├── controllers/        parse → call domain → serialise. ~15 lines each.
├── validators/         request shape (zod). Not business rules.
└── serialisers/        domain object → wire DTO. Strips what must not leave.

domain/                 no express, no pg, no fetch. Pure, fast to test.
├── entities/           AuditLog — what the thing is
├── services/           recordAction() — what may happen to it
├── policies/           who may read the log. Pure predicates.
├── events/             nothing published yet; audit is a sink, not a source
└── errors/             typed domain errors, mapped to HTTP at the edge

infrastructure/         the only place the outside world is touched
├── repositories/       audit-log.repository.js — the ONLY place audit_logs SQL lives
├── publishers/         outbox writes, when the event bus exists
└── clients/            typed calls to other modules. Empty here by design.

                        (migrations live in backend/migrations/ — one folder for the whole backend)
```

## Why this module is the easy one — and where it stops being representative

Audit has no cross-module JOINs, so it does not exercise the hard part. Do not
conclude from a clean audit migration that `student` (12 tables touched, 17
`students JOIN users`) will go the same way. Audit proves the *layering*; the
JOIN problem is proved or disproved by `identity` and `student`, which should
be second and third for that reason.

## One real constraint

`middleware/audit.js` is mounted globally on `/api/` in `server.js` and writes a
row for every mutating request across every module. That is a cross-cutting
concern, not an audit-module concern. When it moves, the write path belongs in
`src/shared/http/` as middleware that *calls* this module's domain service —
otherwise every other module ends up importing audit's internals, which is the
one thing the structure exists to prevent.

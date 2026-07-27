# student

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `students`, `enrollments`
From: `routes/students.js` (934) — the largest single router

## Migrate this third, right after identity

It is the proof that the layering survives contact with a real domain. 934 lines
holding HTTP parsing, validation, business rules and 59 inline `db.prepare`
calls in the same function bodies. Splitting it into api/domain/infrastructure
is the first genuinely hard one.

## The hard parts

- **17 `students JOIN users`** — the single most common cross-boundary JOIN in
  the codebase. Fine in a monolith; it is the first thing that breaks on a
  service split. Decide now whether the eventual answer is a read projection or
  a denormalised `student_name` column, because the answer shapes the repository.
- Also joins `batches`, `centers`, `courses`, `installments`, `invoices`,
  `certificates`, `attendance`, `sessions` — 12 tables, 5 future modules.
- Owns bulk import (Excel via `xlsx`) and admissions, which calls `codegen.js`
  for student/user code generation. `codegen.js` is shared — it goes to
  `src/shared/`.

# identity

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `users`, `custom_roles`, `role_permissions`, `role_settings`, `user_centers`
From: `routes/auth.js` (248), `routes/users.js` (257), `middleware/perm.js` (227),
`middleware/auth.js` (29) — 761 lines

## Migrate this second, after audit

Everything else depends on it. 28 of the JOINs that must eventually break point
here (`students JOIN users` ×17, `trainers JOIN users` ×7, `leads JOIN users` ×4).
Until `users` has a clean owner, no other module can be reasoned about.

## The hard parts

- `middleware/perm.js` (227 lines) is the real authorisation boundary and is
  mounted per-route across every module. It belongs in `src/shared/auth/`,
  calling this module's `domain/policies/` — not imported from here directly.
- `user_centers` is created by runtime DDL inside `routes/users.js`. It needs a
  migration before anything else happens.
- `user_documents` gets a `CREATE TABLE IF NOT EXISTS` in three separate files
  (`auth.js`, `users.js`, `students.js`). Decide its owner — probably `student`,
  not here — and delete the other two.
- JWT verification (`middleware/auth.js` + `lib/secret.js`) moves to
  `src/shared/auth/`, because every module needs it and none may own it.

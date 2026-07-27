# org

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `centers`, `center_courses`, `app_settings`, `holidays`, `email_templates`
From: `routes/settings.js` (734), `routes/email-templates.js` (106),
the inline holidays router in `server.js` (L74-140) — 907 lines

## The hard part

`routes/settings.js` is the worst file in the codebase to split. It touches **18
tables** across six future modules: `custom_roles` and `role_permissions`
(identity), `course_modules` and `modules` (catalog), `batches` (scheduling),
`invoices` (finance), `students` (student), `escalation_settings` (workflow),
plus its own. It is a settings *screen* backend, not a domain.

Do not move it as a unit. Split it by destination table and let each fragment
land in the module that owns the table it writes. What remains here is centres,
centre-course mapping and `app_settings`.

The holidays router lives inline in `server.js` rather than in a file — there is
a dead `routes/holidays.js` that was never mounted (deleted). The live code is
the inline block.

Also here: `middleware/center-scope.js` (82) and `middleware/role-settings.js`
(49) — both cross-cutting, so they go to `src/shared/auth/` and call in.

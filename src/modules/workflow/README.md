# workflow

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `approval_requests`, `escalation_ladders`, `escalation_settings`
From: `routes/approvals.js` (78), `middleware/ticket-ladder.js` (138) — 216 lines

## Note

Small module, wide reach. `approvals.js` reads nine tables across five other
modules (`students`, `batches`, `sessions`, `attendance`, `assessments`,
`submissions`, `certificates`, `batch_module_trainers`) because an approval
request can be *about* anything.

That polymorphism is the design problem to solve before moving it: either the
approval row carries a typed reference and this module never reads the target,
or it stays coupled to all five. The first is correct; the second is what
exists.

Escalation settings are configured in the Settings screen (`org`), so the write
path and the read path currently live in different files. They should not.

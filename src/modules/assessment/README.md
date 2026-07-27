# assessment

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `assessments`, `submissions`, `certificates`
From: `routes/assessments.js` (123), `routes/certificates.js` (153) — 276 lines

## Note

Certificate issuance reads attendance percentage (`lib/attendance-stats.js`) and
fee clearance (`installments`, finance) as eligibility gates. Two cross-module
reads, both genuinely part of the business rule — good candidates for
`domain/policies/` calling `infrastructure/clients/` rather than JOINing.

PDF rendering goes to `document`, not here. This module decides *whether* a
certificate may be issued; `document` decides what it looks like.

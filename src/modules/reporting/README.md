# reporting

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: no tables — read-only
From: `routes/reports.js` (300)

## The densest SQL in the codebase

300 lines holding **83 SQL statements and 72 `db.prepare` calls** — more per
line than any other router — spanning 13 tables across every other module.

That is not a defect to refactor away; it is what a reporting layer is. It is
also why reporting must never own a table and never write one. The CQRS read
side in the target diagram exists for exactly this: point it at a replica,
build denormalised projections, and the cross-module reads stop being a
boundary violation and become the design.

Export rendering delegates to `document`. This module produces rows.

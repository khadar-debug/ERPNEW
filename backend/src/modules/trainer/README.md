# trainer

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `trainers`, `trainer_modules`, `leaves`
From: `routes/trainers.js` (388), `routes/leaves.js` (69) — 457 lines

## Note on leaves

`leaves` is owned here rather than by `identity` because a leave is scheduling
capacity, and the approval path is trainer-shaped. Students also apply for
leave against the same table, which is the one wrinkle — if that grows, split
the table before splitting the module.

The frontend for this is already migrated (`features/leaves`), which makes it a
good early backend target too: the contract is already exercised by
`apps/web/tests/e2e/leaves.spec.ts`.

## Not yet ported, and worth knowing

Substitute-trainer assignment on leave approval — filtered by capacity, centre,
time-slot conflict and shift hours — exists in the legacy shell and not in the
new frontend. Whoever moves this module should read that filtering in
`routes/trainers.js` before reimplementing it. Assigning a double-booked
substitute is a real operational failure, not a cosmetic one.

# attendance

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `attendance`
From: `routes/attendance.js` (236), `lib/attendance-stats.js` (43) — 279 lines

## Scale-out candidate #1

One table, high write volume, bounded surface — the diagram names it as the
first genuine extraction target and that is right. It is the clearest case
where a separate deployable would actually earn its cost.

`lib/attendance-stats.js` is imported by four other routers today (`reports`,
`students`, `certificates`, `attendance`). That is a read dependency on this
module's domain logic. It stays here and becomes this module's public surface;
the callers go through it rather than recomputing.

QR check-in (`public/jsQR.js`, 10k lines vendored) is frontend — it belongs in
`apps/web/src/features/qr/`, not here. This module only sees the resulting POST.

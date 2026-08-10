// Filesystem locations for runtime data, in ONE place, resolved for whichever
// layout this file happens to be running in.
//
// ── WHY THIS EXISTS ──────────────────────────────────────────────────────────
// The app is deployed as two copies that differ only in where they keep uploads:
//
//     flat (what pm2 runs)      routes/auth.js  -> <root>/uploads/user-photos
//     nested (this repo)        backend/routes/auth.js -> backend/uploads/private/user-photos
//
// deploy-changes.sh papered over that with `sed` rewrites (FLAT_SED) applied at
// deploy time, plus grep assertions that abort the deploy if a substitution stops
// matching. That made the two copies textually different, which is precisely what
// blocks a real pipeline: the artifact CI builds is not the artifact production
// runs. See CUTOVER.md.
//
// ── HOW THE DUAL LAYOUT IS HANDLED ───────────────────────────────────────────
// This module is shipped to BOTH copies as byte-identical text (the same trick
// lib/base-url.js already uses). `require('../lib/paths')` from a route file
// resolves to <root>/lib/paths.js in the flat layout and backend/lib/paths.js in
// the nested one — so APP_ROOT below lands on <root> and on backend/ respectively,
// with no conditional logic:
//
//     flat    __dirname = <root>/lib    -> APP_ROOT = <root>
//     nested  __dirname = <root>/backend/lib -> APP_ROOT = <root>/backend
//
// The DEFAULTS are deliberately the FLAT layout, because that is where the live
// files physically are. Production behaviour is therefore byte-for-byte what it
// is today — no file has to be moved, and nothing 404s. The nested copy simply
// adopts the same shape, which is what makes the two identical.
//
// ── WHAT IS NOT HERE, AND WHY ────────────────────────────────────────────────
// CF_DIR (lead custom-field uploads) is deliberately absent. Those files are
// served through `app.use('/uploads', express.static(...))`, so their directory
// is coupled to the static root, and the flat copy mounts static differently.
// Unifying it without reading the live root server.js would break lead
// attachments. It keeps its FLAT_SED rule until that file has been diffed —
// Phase 0/1 of CUTOVER.md.
//
// Every value is overridable by environment variable so the container can point
// at a bind-mounted volume without a code change.

const fs = require('fs');
const path = require('path');

// One level up from lib/ — <root> in the flat layout, backend/ in the nested one.
const APP_ROOT = path.join(__dirname, '..');

// Private: never statically served. Delivered only through the authenticated
// sendFile handlers in routes/, so these paths carry no static-mount coupling
// and are safe to relocate.
const PHOTO_DIR = process.env.UPLOAD_PHOTO_DIR || path.join(APP_ROOT, 'uploads', 'user-photos');
const DOC_DIR   = process.env.UPLOAD_DOC_DIR   || path.join(APP_ROOT, 'uploads', 'user-docs');

// The logo is read straight off disk for PDF rendering, so it has no static
// coupling either — but it genuinely lives in different places in the two
// layouts, so resolve by probing rather than guessing. First existing wins;
// if none exist we still return the flat default so the error names a real path.
const LOGO_CANDIDATES = [
  path.join(APP_ROOT, 'public', 'logo.png'),                        // flat: <root>/public/logo.png
  path.join(APP_ROOT, '..', 'frontend', 'legacy', 'logo.png'),      // nested: <root>/frontend/legacy/logo.png
  path.join(APP_ROOT, 'frontend', 'legacy', 'logo.png'),            // flat, if the nested tree is alongside
];
function resolveLogo() {
  if (process.env.LOGO_PATH) return process.env.LOGO_PATH;
  for (const c of LOGO_CANDIDATES) {
    try { if (fs.existsSync(c)) return c; } catch (e) { /* unreadable: try the next */ }
  }
  return LOGO_CANDIDATES[0];
}
const LOGO = resolveLogo();

// Created here rather than at each call site so a fresh install or a new bind
// mount does not depend on which route happens to be exercised first.
for (const d of [PHOTO_DIR, DOC_DIR]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* non-fatal: surfaces on first write */ }
}

module.exports = { APP_ROOT, PHOTO_DIR, DOC_DIR, LOGO };

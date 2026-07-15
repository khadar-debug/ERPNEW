// Ticket escalation ladder + SLA due-date helper.
//
// Every ticket is raised by a user whose role determines which chain of
// responders (the "ladder") the ticket climbs. The raiser is never a rung on
// their own ladder — a ticket starts assigned to the FIRST rung. When a rung
// breaches its SLA (see escalation_settings via routes/settings.effectiveSlaHours)
// without responding, the ticket auto-escalates to the next rung. The top rung
// (admin) has nowhere further to go.
//
// Confirmed ladders (by raiser role). NOTE the display names (label-only rename —
// the internal keys below are unchanged): coordinator shows as "HO Manager",
// admin as "CEO", center_manager as "Center Manager", regional_manager as
// "Coordinator", counselor as "Telecaller".
//   Student     -> Telecaller -> Center Manager -> HO Manager -> CEO
//   Trainer     -> Center Manager -> HO Manager -> CEO
//   Center Mgr  (center_manager)   -> HO Manager -> CEO
//   HO Manager  (coordinator)      -> CEO
//   Telecaller  (counselor)        -> Center Manager -> HO Manager -> CEO
// Roles not listed by the client (parent, regional_manager, accounts) fall back
// to sensible chains that still terminate at CEO.

const LADDERS = {
  student:          ['counselor', 'center_manager', 'coordinator', 'admin'],
  parent:           ['counselor', 'center_manager', 'coordinator', 'admin'],
  trainer:          ['center_manager', 'coordinator', 'admin'],
  center_manager:   ['coordinator', 'admin'],
  counselor:        ['center_manager', 'coordinator', 'admin'],
  regional_manager: ['coordinator', 'admin'],
  accounts:         ['coordinator', 'admin'],
  coordinator:      ['admin'],
  admin:            ['admin'],
};

// ── DB-backed ladder overrides (Settings → Escalation Matrix) ────────────────
// LADDERS above is the built-in DEFAULT. The CEO can override any ladder from the
// UI; overrides live in the escalation_ladders table and are merged OVER the
// defaults into a short-lived cache. The sync accessors below read that cache
// when warm, otherwise the defaults — so before the first DB load (or if the
// table is missing) behaviour is byte-for-byte identical to the old hard-coded
// module. Call loadLadders() (async) to refresh the cache; ticket routes await it
// once per request before using the sync helpers.
let _cache = null;
let _cacheAt = 0;
const CACHE_MS = 10 * 1000;

async function loadLadders(force = false) {
  const now = Date.now();
  if (!force && _cache && now - _cacheAt < CACHE_MS) return _cache;
  const merged = {};
  for (const k in LADDERS) merged[k] = LADDERS[k].slice();
  try {
    const { db } = require('../database');
    const rows = await db.prepare('SELECT raiser_role, rungs FROM escalation_ladders').all();
    for (const row of rows) {
      let arr = null;
      try { arr = JSON.parse(row.rungs); } catch (e) { /* skip malformed */ }
      if (Array.isArray(arr) && arr.length) merged[row.raiser_role] = arr;
    }
  } catch (e) { /* table absent / DB error — defaults only */ }
  _cache = merged; _cacheAt = now;
  return _cache;
}

function invalidateLadders() { _cache = null; _cacheAt = 0; }

// The ladder map currently in force: the cache if warm, else the defaults.
function _map() { return _cache || LADDERS; }

// Full merged map for the config API (loads from DB first).
async function getLadders() { return await loadLadders(); }
function defaultLadders() { return LADDERS; }

// Upsert one raiser role's ladder, then invalidate the cache.
async function setLadder(raiserRole, rungs) {
  const { db } = require('../database');
  await db.prepare(`INSERT INTO escalation_ladders (raiser_role, rungs, updated_at)
    VALUES (?, ?, to_char(now(),'YYYY-MM-DD HH24:MI:SS'))
    ON CONFLICT(raiser_role) DO UPDATE SET rungs=excluded.rungs, updated_at=excluded.updated_at`)
    .run(raiserRole, JSON.stringify(rungs));
  invalidateLadders();
}

// Remove a raiser role's override, reverting it to the built-in default.
async function resetLadder(raiserRole) {
  const { db } = require('../database');
  await db.prepare('DELETE FROM escalation_ladders WHERE raiser_role=?').run(raiserRole);
  invalidateLadders();
}

// Ladder for a raiser role; unknown/custom roles fall back to the full student
// ladder so their tickets still reach a human and eventually admin.
function ladderFor(raiserRole) {
  const m = _map();
  return m[raiserRole] || m.student || LADDERS.student;
}

// The rung a freshly-raised ticket is assigned to.
function startRole(raiserRole) {
  return ladderFor(raiserRole)[0];
}

// The next rung above currentRole on the raiser's ladder, or null if currentRole
// is already the top (or not found — treated as top for safety).
function nextRole(raiserRole, currentRole) {
  const ladder = ladderFor(raiserRole);
  const i = ladder.indexOf(currentRole);
  if (i === -1) return null;
  return i + 1 < ladder.length ? ladder[i + 1] : null;
}

// 1-based level of currentRole on the raiser's ladder (1 = first rung).
function levelOf(raiserRole, currentRole) {
  const i = ladderFor(raiserRole).indexOf(currentRole);
  return i === -1 ? 1 : i + 1;
}

// Format a JS Date to the app's text-timestamp convention ('YYYY-MM-DD HH:MM:SS').
function fmt(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Compute when the current rung breaches SLA. SLA hours are keyed off the
// RAISER's role (falling back to the __common__ default), so a ticket keeps a
// consistent priority-based clock as it climbs. Returns a timestamp string, or
// null when no SLA is configured (=> the ticket never auto-escalates).
async function computeDueAt(raiserRole, priority, from = new Date()) {
  const { effectiveSlaHours } = require('../routes/settings');
  const hours = await effectiveSlaHours(raiserRole, priority);
  if (hours == null || !(hours > 0)) return null;
  return fmt(new Date(from.getTime() + hours * 3600 * 1000));
}

module.exports = {
  LADDERS, ladderFor, startRole, nextRole, levelOf, computeDueAt, fmt,
  loadLadders, invalidateLadders, getLadders, defaultLadders, setLadder, resetLadder,
};

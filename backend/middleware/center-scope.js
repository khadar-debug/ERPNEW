const { db } = require('../database');

// Roles whose data is restricted to their assigned center(s).
// - Single-center roles use users.center_id.
// - Multi-center roles oversee MANY centers, mapped in the user_centers table
//   (falling back to users.center_id when no explicit mapping exists yet).
// Coordinator (regional_manager) is a SINGLE-center role; HO Manager (coordinator),
// Center Manager, Accounts and Telecaller (counselor) may span multiple centers.
// Admins always see everything; a scoped user with NO center assigned also sees
// everything (matches the pre-existing convention — assignment is a setup step).
const SINGLE_CENTER_ROLES = ['regional_manager'];
const MULTI_CENTER_ROLES = ['coordinator', 'counselor', 'accounts', 'center_manager'];
const CENTER_SCOPED_ROLES = [...SINGLE_CENTER_ROLES, ...MULTI_CENTER_ROLES];

// ── Optional per-role scope overrides (Settings → User Roles) ────────────────
// role_settings.data_scope, when set, overrides the hard-coded logic below:
//   'all'    → no center restriction
//   'center' → restrict to the user's assigned center(s)
//   'batch'  → no center restriction here (batch narrowing is applied by
//              trainer-scope); center filter is relaxed so the two don't fight.
// When no row exists (or data_scope is NULL) the ORIGINAL behaviour applies, so
// nothing changes until an admin picks a scope. Cached briefly to avoid per-call
// DB hits; the Settings screen invalidates via its own reload.
let _scopeCache = null;
let _scopeAt = 0;
const SCOPE_CACHE_MS = 10 * 1000;
async function roleScopeMap() {
  const now = Date.now();
  if (_scopeCache && now - _scopeAt < SCOPE_CACHE_MS) return _scopeCache;
  const map = {};
  try {
    const rows = await db.prepare('SELECT role, data_scope FROM role_settings WHERE data_scope IS NOT NULL').all();
    for (const r of rows) map[r.role] = r.data_scope;
  } catch (e) { /* table missing — no overrides */ }
  _scopeCache = map; _scopeAt = now;
  return map;
}
function invalidateScopeCache() { _scopeCache = null; }

// Resolve the concrete center ids assigned to a user, multi-center aware.
async function assignedCenterIds(user) {
  const rows = await db.prepare('SELECT center_id FROM user_centers WHERE user_id=?').all(user.id);
  const ids = (rows || []).map(r => Number(r.center_id)).filter(Number.isInteger);
  if (ids.length) return ids;
  const u = await db.prepare('SELECT center_id FROM users WHERE id=?').get(user.id);
  return u && u.center_id ? [Number(u.center_id)] : null;
}

// Returns an array of center ids the user is limited to, or null for "no
// restriction" (admins, unscoped roles, or a scoped user with nothing assigned).
async function centerScopeIds(user) {
  if (!user || user.role === 'admin') return null;
  try {
    const overrides = await roleScopeMap();
    const override = overrides[user.role];
    if (override === 'all' || override === 'batch') return null;      // explicit relax
    if (override === 'center') return await assignedCenterIds(user);   // explicit center scope

    // ── No override: original behaviour, unchanged ──
    if (!CENTER_SCOPED_ROLES.includes(user.role)) return null;
    if (MULTI_CENTER_ROLES.includes(user.role)) {
      const rows = await db.prepare('SELECT center_id FROM user_centers WHERE user_id=?').all(user.id);
      const ids = (rows || []).map(r => Number(r.center_id)).filter(Number.isInteger);
      // Fall back to a single users.center_id if no explicit mapping exists yet.
      if (!ids.length) {
        const u = await db.prepare('SELECT center_id FROM users WHERE id=?').get(user.id);
        if (u && u.center_id) return [Number(u.center_id)];
        return null;
      }
      return ids;
    }
    const row = await db.prepare('SELECT center_id FROM users WHERE id=?').get(user.id);
    return row && row.center_id ? [Number(row.center_id)] : null;
  } catch (e) { return null; }
}

// Backward-compatible single-id helper (existing callers using "AND center_id=?").
// Returns the id only when the scope is exactly one center; otherwise null so a
// multi-center user is never incorrectly narrowed to a single center.
async function centerScope(user) {
  const ids = await centerScopeIds(user);
  return ids && ids.length === 1 ? ids[0] : null;
}

module.exports = { centerScope, centerScopeIds, assignedCenterIds, invalidateScopeCache, CENTER_SCOPED_ROLES, SINGLE_CENTER_ROLES, MULTI_CENTER_ROLES };

const { db } = require('../database');

// Reads per-role behavioural settings (scope / financial / maker-checker) from
// the role_settings table. Everything here is OPT-IN: when a role has no row,
// getRoleSettings returns an empty object and callers fall back to their
// original behaviour, so nothing changes until an admin configures a role.
// Cached briefly to keep hot paths (admissions, deletes) cheap.

let _cache = null;
let _at = 0;
const CACHE_MS = 10 * 1000;

async function loadAll() {
  const now = Date.now();
  if (_cache && now - _at < CACHE_MS) return _cache;
  const map = {};
  try {
    const rows = await db.prepare('SELECT * FROM role_settings').all();
    for (const r of rows) map[r.role] = r;
  } catch (e) { /* table missing — no settings */ }
  _cache = map; _at = now;
  return map;
}

function invalidate() { _cache = null; }

async function getRoleSettings(role) {
  const all = await loadAll();
  return all[role] || {};
}

// Files an approval request. Returns the created row's id.
async function createApprovalRequest({ user, type, resource, resource_id, payload, amount }) {
  const r = await db.prepare(`INSERT INTO approval_requests
    (type, requested_by, requested_by_email, requested_by_role, resource, resource_id, payload, amount, status)
    VALUES (?,?,?,?,?,?,?,?, 'pending') RETURNING id`).get(
      type,
      user && user.id ? user.id : null,
      user && user.email ? user.email : null,
      user && user.role ? user.role : null,
      resource || null,
      resource_id != null ? String(resource_id) : null,
      payload ? (typeof payload === 'string' ? payload : JSON.stringify(payload)) : null,
      amount != null ? Number(amount) : null
    );
  return r && r.id;
}

module.exports = { getRoleSettings, createApprovalRequest, invalidate };

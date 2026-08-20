const { db } = require('../database');

// ── Configurable role permissions (Settings → User Roles) ────────────────────
// Each permission key is enforced at specific API endpoints via requirePerm().
// If no row exists in role_permissions for a (role, perm) pair, the DEFAULTS
// below apply — these mirror the original hard-coded requireRole guards, so
// behaviour is unchanged until an admin edits the matrix.
//
// PHASE 3 (ADDITIVE): the original six permissions below are preserved exactly
// — same keys, same labels, same DEFAULTS. We only ADD metadata (module/op) for
// UI grouping, plus a second block of per-module View/Create/Export keys. The
// new keys default to the same staff roles that can already reach those screens,
// so nothing changes until an admin ticks a box. Custom roles (custom_roles
// table) are merged into ROLES at runtime.

// The original six — DO NOT change keys/labels/defaults. `module`/`op` are new,
// optional hints used only for grouping in the Settings UI.
const CORE_PERMS = [
  { key: 'manage_batches',     label: 'Edit Batches',         module: 'batches',      op: 'edit',   core: true },
  { key: 'approve_leave',      label: 'Approve Leave',        module: 'leaves',       op: 'approve', core: true },
  { key: 'issue_certificates', label: 'Issue Certificates',   module: 'certificates', op: 'manage', core: true },
  { key: 'edit_records',       label: 'Edit Student Records', module: 'students',     op: 'edit',   core: true }
];

// Modules that get the new per-module View / Create / Export toggles.
const MODULES = [
  { key: 'students',     label: 'Students' },
  { key: 'batches',      label: 'Batches' },
  { key: 'attendance',   label: 'Attendance' },
  { key: 'fees',         label: 'Fees & Invoices' },
  { key: 'certificates', label: 'Certificates' },
  { key: 'reports',      label: 'MIS Reports' },
  { key: 'leads',        label: 'Leads & Enquiry' },
  { key: 'forms',        label: 'Enquiry Forms' },
  { key: 'trainers',     label: 'Trainers' },
  { key: 'tickets',      label: 'Support Tickets' }
];

// Standard operations shown for every module. NOTE: the `create` KEY is kept
// (existing enforced keys like create_tickets/view_tickets depend on it) but it
// is LABELLED "Add" per the admin's request. Export is NOT a standard op any
// more — it is attached to the MIS Reports module only (see the build loop).
const OPS = [
  { key: 'view',   label: 'View' },
  { key: 'create', label: 'Add' },
  { key: 'edit',   label: 'Edit' },
  { key: 'update', label: 'Update' },
  { key: 'delete', label: 'Delete' }
];

// Per-module operation overrides. A module not listed here gets the full OPS set
// above. These reflect the operations each module actually supports:
//  • attendance   — View / Edit / Update only (edit_attendance guards recording;
//                   no Add, no Delete).
//  • batches      — no generic "Edit" (the enforced "Edit Batches" core perm covers it).
//  • students     — no generic "Edit" (the enforced "Edit Student Records" core perm covers it).
//  • certificates — View only here; issuing is the "Issue Certificates" core perm.
//  • reports      — View only; Export is added separately below (MIS-Reports-only).
//  • tickets      — no "Edit"; view_tickets/create_tickets are enforced.
//  • forms        — View / Add / Edit / Delete (no "Update": the builder saves the
//                   whole form, there is no fill-a-blank-field operation).
const MODULE_OPS = {
  attendance:   ['view', 'edit', 'update'],
  batches:      ['view', 'create', 'update', 'delete'],
  students:     ['view', 'create', 'update', 'delete'],
  certificates: ['view'],
  reports:      ['view'],
  tickets:      ['view', 'create', 'update', 'delete'],
  forms:        ['view', 'create', 'edit', 'delete']
};

// Base (built-in) roles. Custom roles are appended at runtime via loadRoles().
// NOTE display-name renames (label-only, keys unchanged): center_manager shows
// as "Center Manager", regional_manager shows as "Coordinator", coordinator
// shows as "HO Manager", admin as "CEO", counselor as "Telecaller".
const ROLES = ['admin', 'coordinator', 'center_manager', 'regional_manager', 'trainer', 'accounts', 'counselor', 'student', 'parent'];

// Staff roles that currently have working access to the operational screens.
// The new View/Create/Export keys default to these so existing access is
// reproduced exactly. student/parent are portal roles and are excluded.
const STAFF_ROLES = ['admin', 'coordinator', 'center_manager', 'regional_manager', 'trainer', 'accounts', 'counselor'];

// Center Manager (one center) and Regional Manager (many centers) are oversight
// roles: they can manage batches, approve leave, issue certificates and edit
// records within their scope, but do NOT mark attendance (trainer's job) and
// cannot delete records by default. Admins can change any of this in the matrix.
const CORE_DEFAULTS = {
  manage_batches:     ['admin', 'coordinator', 'center_manager', 'regional_manager'],
  approve_leave:      ['admin', 'coordinator', 'center_manager', 'regional_manager'],
  issue_certificates: ['admin', 'coordinator', 'center_manager', 'regional_manager'],
  edit_records:       ['admin', 'coordinator', 'center_manager', 'regional_manager']
};

// Build the full PERMS list (core six first, then module × op) and a matching
// DEFAULTS map. New keys default to STAFF_ROLES (current behaviour preserved).
const PERMS = [...CORE_PERMS];
const DEFAULTS = { ...CORE_DEFAULTS };
const OP_BY_KEY = Object.fromEntries(OPS.map(o => [o.key, o]));
for (const m of MODULES) {
  const opKeys = MODULE_OPS[m.key] || OPS.map(o => o.key);
  for (const ok of opKeys) {
    const o = OP_BY_KEY[ok];
    const key = `${o.key}_${m.key}`;                 // e.g. view_students, add(create)_students
    PERMS.push({ key, label: `${o.label} ${m.label}`, module: m.key, op: o.key });
    DEFAULTS[key] = [...STAFF_ROLES];
  }
}

// Export is a MIS-Reports-only capability. Every other module deliberately has
// no export toggle. `export_reports` keeps its original key so any permission
// already saved for it stays valid.
PERMS.push({ key: 'export_reports', label: 'Export MIS Reports', module: 'reports', op: 'export' });
DEFAULTS['export_reports'] = [...STAFF_ROLES];

// The enforced guards for two actions moved off the retired core perms onto their
// CRUD equivalents, so keep their ORIGINAL effective access (nothing changes for
// users until an admin edits the matrix):
//   attendance recording:  mark_attendance -> edit_attendance
//   batch deletion:         delete_records  -> delete_batches
DEFAULTS['edit_attendance'] = ['admin', 'coordinator', 'trainer'];
DEFAULTS['delete_batches']  = ['admin', 'coordinator'];

// edit_fees now covers ONE action: RECORDING a payment (PUT /fees/installments/:id/pay).
// Default access is admin + HO Manager ('coordinator') so coordinators keep collecting
// fees, and no other role gains it until an admin ticks "Edit Fees & Invoices" in Settings.
//
// It deliberately does NOT cover AMENDING an issued document. Cancelling or revising a
// receipt, editing receipt details, editing an installment's schedule, and cancelling or
// reissuing an invoice are all requireRole('admin') in the routes (admin === CEO), as are
// refund and hard-delete. That is intentional: this matrix is editable from Settings
// (loadMatrix() lets a role_permissions row override these DEFAULTS), so a permission
// check could be widened without anyone noticing. requireRole cannot. Do not "simplify"
// those routes back to requirePerm('edit_fees') — it would hand coordinators the ability
// to rewrite invoices and receipts the customer already holds a copy of.
DEFAULTS['edit_fees'] = ['admin', 'coordinator'];

// Support tickets are a universal channel: EVERY role (including the student and
// parent portal roles) may raise a ticket and view their own. So view/create for
// tickets default to all roles, overriding the staff-only default set above.
// Export stays staff-only. Admins can still tighten this in the matrix.
DEFAULTS['view_tickets'] = [...ROLES];
DEFAULTS['create_tickets'] = [...ROLES];

// Enquiry Forms split off from the Leads module (they used to ride on the
// view/create/edit/delete_leads keys). These defaults copy the trainer/accounts-
// free access the Leads keys have as SAVED ROWS in the production matrix — not
// the STAFF_ROLES code default above. That is deliberate tightening for fresh
// databases: trainer and accounts never used the forms screens, and delete
// starts admin-only (matching delete_leads in production). On production itself
// nothing changes because the saved Leads rows already granted exactly this set.
// Admins can tighten/widen Forms independently of Leads from now on.
DEFAULTS['view_forms']   = ['admin', 'coordinator', 'center_manager', 'regional_manager', 'counselor'];
DEFAULTS['create_forms'] = ['admin', 'coordinator', 'center_manager', 'regional_manager', 'counselor'];
DEFAULTS['edit_forms']   = ['admin', 'coordinator', 'center_manager', 'regional_manager', 'counselor'];
DEFAULTS['delete_forms'] = ['admin'];

// The trainer sidebar starts from a fixed baseline that the matrix can only
// WIDEN (paintRoleAccessAPI in the frontend ORs matrix grants on top). The
// module defaults above tick every staff role — including trainer — so on any
// database WITHOUT saved role_permissions rows (fresh install, staging, a
// restored backup) trainers would silently gain the org-wide Fees, MIS
// Reports, Certificates, Leads and Trainers screens. GET /fees/installments
// and GET /reports/* are not center-scoped for trainers, so that would expose
// org-wide financials. Drop trainer from those view defaults: widening the
// trainer menu must be an explicit admin tick in Settings (as it was for
// View Students), never an accident of missing DB rows. Saved rows still
// override these defaults either way.
for (const k of ['view_fees', 'view_reports', 'view_certificates', 'view_leads', 'view_trainers']) {
  DEFAULTS[k] = DEFAULTS[k].filter(r => r !== 'trainer');
}

// Small cache so we don't hit the DB on every request
let _cache = null;
let _cacheAt = 0;
let _rolesCache = null;
let _rolesAt = 0;
const CACHE_MS = 10 * 1000;

// All roles = built-in ROLES + admin-defined custom_roles. Falls back to the
// built-in list if the table is missing (older DB / migration not yet run).
async function loadRoles() {
  const now = Date.now();
  if (_rolesCache && now - _rolesAt < CACHE_MS) return _rolesCache;
  let roles = [...ROLES];
  try {
    const rows = await db.prepare('SELECT key FROM custom_roles ORDER BY id').all();
    for (const r of rows) if (r.key && !roles.includes(r.key)) roles.push(r.key);
  } catch (e) { /* table may not exist yet — built-in roles only */ }
  _rolesCache = roles; _rolesAt = now;
  return roles;
}

async function loadMatrix() {
  const now = Date.now();
  if (_cache && now - _cacheAt < CACHE_MS) return _cache;
  const roles = await loadRoles();
  const matrix = {};
  for (const p of PERMS) {
    matrix[p.key] = {};
    const def = DEFAULTS[p.key] || [];
    for (const r of roles) matrix[p.key][r] = def.includes(r);   // custom roles start empty
  }
  try {
    const rows = await db.prepare('SELECT role, perm, allowed FROM role_permissions').all();
    for (const row of rows) {
      if (matrix[row.perm] && roles.includes(row.role)) matrix[row.perm][row.role] = !!Number(row.allowed);
    }
  } catch (e) { /* table may not exist yet — defaults apply */ }
  _cache = matrix; _cacheAt = now;
  return matrix;
}

function invalidateCache() { _cache = null; _rolesCache = null; }

// Programmatic check (used by routes that guard optionally, e.g. exports).
async function can(role, perm) {
  if (role === 'admin') return true;
  const matrix = await loadMatrix();
  return !!(matrix[perm] && matrix[perm][role]);
}

// Express middleware: allow the request only if the user's role has this permission.
// Admin is always allowed (safety net so admins can never lock themselves out).
function requirePerm(perm) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (req.user.role === 'admin') return next();
    const matrix = await loadMatrix();
    if (matrix[perm] && matrix[perm][req.user.role]) return next();
    return res.status(403).json({ error: 'Your role does not have the "' + perm.replace(/_/g, ' ') + '" permission' });
  };
}

// ── Field-level Edit vs Update enforcement ───────────────────────────────────
// Business model: when editing an EXISTING record,
//   • filling a field that was BLANK        -> needs the module's UPDATE permission
//   • changing a field that ALREADY had data -> needs the module's EDIT permission
// Unchanged fields need no permission; admins always pass.
//
// `perms` names the exact permission keys to check ({ edit, update }) because some
// modules use non-standard keys — e.g. Students has no `edit_students`; its "edit"
// capability is the core `edit_records`, while its "update" is `update_students`.
//
// Returns { ok:true } when allowed, or { ok:false, error } with a clear message
// naming the missing permission and the offending fields (caller returns 403).
function _fpEmpty(v) { return v === null || v === undefined || String(v).trim() === ''; }

async function checkFieldEdits(role, perms, existingRow, changes) {
  if (role === 'admin') return { ok: true };
  const fill = [];    // blank -> value      (needs UPDATE)
  const change = [];  // value -> new value  (needs EDIT)
  for (const [field, rawNew] of Object.entries(changes || {})) {
    if (rawNew === undefined) continue;                 // not part of this save
    const newVal = _fpEmpty(rawNew) ? '' : String(rawNew).trim();
    if (newVal === '') continue;                        // no value being set (blank/COALESCE keeps old)
    const oldRaw = existingRow ? existingRow[field] : undefined;
    const oldVal = _fpEmpty(oldRaw) ? '' : String(oldRaw).trim();
    if (oldVal === '') fill.push(field);                // filling a previously-empty field
    else if (newVal !== oldVal) change.push(field);     // changing an existing value
  }
  if (change.length && !(await can(role, perms.edit))) {
    return { ok: false, error: 'Your role lacks the "Edit" permission required to change existing values (' + change.join(', ') + '). "Edit" allows modifying fields that already have a value.' };
  }
  if (fill.length && !(await can(role, perms.update))) {
    return { ok: false, error: 'Your role lacks the "Update" permission required to fill empty fields (' + fill.join(', ') + '). "Update" allows adding data to fields that are currently blank.' };
  }
  return { ok: true };
}

module.exports = {
  requirePerm, loadMatrix, invalidateCache, can, checkFieldEdits,
  PERMS, ROLES, DEFAULTS, MODULES, OPS, CORE_PERMS, STAFF_ROLES, loadRoles
};

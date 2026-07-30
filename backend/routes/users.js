const express = require('express');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { loadRoles, ROLES: BASE_ROLES } = require('../middleware/perm');

let multer;
try { multer = require('multer'); } catch (e) {}
const upload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 10 } }) : null;
const uploadMw = upload ? upload.array('documents', 10) : (req, res, next) => next();

const DOC_DIR = path.join(__dirname, '..', 'uploads', 'private', 'user-docs');
try { fs.mkdirSync(DOC_DIR, { recursive: true }); } catch (e) {}

const router = express.Router();
router.use(authenticate);

// Roles manageable from this screen. Trainers and students are created from their
// own pages (so their trainer/student records get created alongside the login).
const MANAGED_ROLES = ['admin', 'coordinator', 'center_manager', 'regional_manager', 'accounts', 'counselor', 'parent'];
// Managed roles including any admin-defined custom roles (which are also managed
// from this screen). Built-in trainer/student stay excluded — they have their
// own pages. Falls back to the static list if custom roles can't be loaded.
async function managedRoles() {
  try {
    const all = await loadRoles();
    const custom = all.filter(r => !BASE_ROLES.includes(r)); // custom_roles only
    return [...MANAGED_ROLES, ...custom];
  } catch (e) { return MANAGED_ROLES; }
}
// Roles that own MANY centers: their assignments live in the user_centers table
// (a single primary is still mirrored to users.center_id for backward compatibility).
// Coordinator (regional_manager) is intentionally NOT here — it is a single-center role.
const MULTI_CENTER_ROLES = ['coordinator', 'center_manager', 'accounts', 'counselor'];
const DEFAULT_PASSWORD = 'User@123';

// Parse a center_ids payload that may arrive as a JSON string, a comma list,
// a single value, or an array (FormData sends strings). Returns unique ints.
function parseCenterIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let arr = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('[')) { try { arr = JSON.parse(s); } catch (e) { arr = []; } }
    else arr = s.split(',');
  }
  if (!Array.isArray(arr)) arr = [arr];
  const out = [];
  for (const v of arr) { const n = Number(v); if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n); }
  return out;
}

// Replace a user's multi-center assignments with the given list.
async function syncUserCenters(userId, centerIds) {
  await db.prepare('DELETE FROM user_centers WHERE user_id=?').run(userId);
  for (const cid of centerIds) {
    await db.prepare('INSERT INTO user_centers (user_id, center_id) VALUES (?,?) ON CONFLICT (user_id, center_id) DO NOTHING').run(userId, cid);
  }
}

// One-time, idempotent migrations
let _migrated = false;
async function ensureCols() {
  if (_migrated) return;
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS document_name TEXT");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password INTEGER DEFAULT 0");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS center_id INTEGER");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TEXT");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_attempts INTEGER DEFAULT 0");
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TEXT");
  await db.exec(`CREATE TABLE IF NOT EXISTS user_documents (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    file_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    uploaded_at TEXT
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS user_centers (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    center_id INTEGER NOT NULL REFERENCES centers(id) ON DELETE CASCADE,
    UNIQUE(user_id, center_id)
  )`);
  _migrated = true;
}

// Save uploaded files (multer memory buffers) as named documents for a user.
// Labels come as a JSON array in req.body.doc_labels, aligned with req.files order.
async function saveDocuments(userId, files, labelsJson) {
  if (!files || !files.length) return;
  let labels = [];
  try { labels = JSON.parse(labelsJson || '[]'); } catch (e) {}
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const label = (labels[i] || '').toString().trim() || (f.originalname || 'Document');
    const safe = (f.originalname || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    const stored = 'u' + userId + '_' + Date.now() + '_' + i + '_' + safe;
    fs.writeFileSync(path.join(DOC_DIR, stored), f.buffer);
    await db.prepare(`INSERT INTO user_documents (user_id, label, file_name, stored_name, uploaded_at)
      VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`).run(userId, label, safe, stored);
  }
}

// GET /users — system users (excludes trainers & students, they have their own pages)
router.get('/', requireRole('admin'), async (req, res) => {
  try {
    await ensureCols();
    const rows = await db.prepare(`SELECT u.id, u.name, u.email, u.phone, u.role,
      COALESCE(u.status,'active') as status, u.center_id, c.name as center_name, u.created_at, u.last_login,
      (SELECT COUNT(*) FROM user_documents d WHERE d.user_id=u.id) as doc_count
      FROM users u LEFT JOIN centers c ON u.center_id=c.id
      WHERE u.role NOT IN ('trainer','student') ORDER BY u.name`).all();
    // Attach multi-center assignments (used by regional_manager) and readable names.
    const out = [];
    for (const r of rows) {
      const mc = await db.prepare(`SELECT uc.center_id, ct.name FROM user_centers uc
        LEFT JOIN centers ct ON ct.id=uc.center_id WHERE uc.user_id=? ORDER BY ct.name`).all(r.id);
      out.push({
        ...r, doc_count: Number(r.doc_count),
        center_ids: mc.map(x => Number(x.center_id)),
        center_names: mc.map(x => x.name).filter(Boolean)
      });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /users — create a system user (default password User@123, must change at first login)
router.post('/', requireRole('admin'), uploadMw, async (req, res) => {
  try {
    await ensureCols();
    const { name, email, phone, role, status, center_id } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Name is required' });
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'A valid email is required' });
    const allowedRoles = await managedRoles();
    if (!allowedRoles.includes(role)) return res.status(400).json({ error: 'Role must be one of: ' + allowedRoles.join(', ') });
    const dup = await db.prepare('SELECT id FROM users WHERE LOWER(email)=LOWER(?)').get(email.trim());
    if (dup) return res.status(400).json({ error: 'A user with this email already exists' });
    const hash = bcrypt.hashSync(DEFAULT_PASSWORD, 10);
    // Auto-generate user code: USR + YYMMDD + running count (manual override respected).
    const userCode = await require('../codegen').resolveCode({ table: 'users', prefix: name.trim(), provided: req.body.user_code, fromName: true });
    const r = await db.prepare(`INSERT INTO users (name, email, password_hash, role, phone, status, center_id, must_change_password, user_code, created_at)
      VALUES (?,?,?,?,?,?,?,1,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`)
      .run(name.trim(), email.trim().toLowerCase(), hash, role, phone || null,
        status === 'inactive' ? 'inactive' : 'active', center_id ? Number(center_id) : null, userCode);
    const id = r.lastInsertRowid;
    // Regional managers own many centers → store the list in user_centers.
    if (MULTI_CENTER_ROLES.includes(role)) {
      await syncUserCenters(id, parseCenterIds(req.body.center_ids));
    }
    await saveDocuments(id, req.files, req.body.doc_labels);
    // Welcome email with credentials — fire-and-forget, never blocks user creation.
    // notifications.sendEmail handles the "SMTP not configured" case by skipping.
    try {
      const notif = require('../notifications');
      const { resolveBaseUrl } = require('../lib/base-url');
      const loginUrl = resolveBaseUrl(req);
      notif.sendWelcomeCredentials({
        to: email.trim().toLowerCase(), name: name.trim(), role,
        password: DEFAULT_PASSWORD, loginUrl, mustChange: true
      });
    } catch (e) { /* non-fatal */ }
    res.status(201).json({ id, user_code: userCode, message: 'User created', default_password: DEFAULT_PASSWORD });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /users/:id — update details / role / status / center, optionally add documents
router.put('/:id', requireRole('admin'), uploadMw, async (req, res) => {
  try {
    await ensureCols();
    const u = await db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
    if (!u) return res.status(404).json({ error: 'User not found' });
    if (u.role === 'trainer' || u.role === 'student') return res.status(400).json({ error: 'Trainers and students are managed from their own pages' });
    const { name, email, phone, role, status, center_id } = req.body;
    if (role && !(await managedRoles()).includes(role)) return res.status(400).json({ error: 'Invalid role' });
    if (status === 'inactive' && Number(req.params.id) === Number(req.user.id)) {
      return res.status(400).json({ error: 'You cannot deactivate your own account' });
    }
    if (email && email.trim().toLowerCase() !== (u.email || '').toLowerCase()) {
      const dup = await db.prepare('SELECT id FROM users WHERE LOWER(email)=LOWER(?) AND id!=?').get(email.trim(), req.params.id);
      if (dup) return res.status(400).json({ error: 'A user with this email already exists' });
    }
    await db.prepare('UPDATE users SET name=?, email=?, phone=?, role=?, status=?, center_id=? WHERE id=?').run(
      (name || u.name).trim(), (email || u.email).trim().toLowerCase(), phone !== undefined ? (phone || null) : u.phone,
      role || u.role, status === 'inactive' ? 'inactive' : (status === 'active' ? 'active' : (u.status || 'active')),
      center_id !== undefined ? (center_id ? Number(center_id) : null) : u.center_id, req.params.id);
    // Sync multi-center assignments based on the effective role.
    const effectiveRole = role || u.role;
    if (MULTI_CENTER_ROLES.includes(effectiveRole)) {
      if (req.body.center_ids !== undefined) {
        await syncUserCenters(Number(req.params.id), parseCenterIds(req.body.center_ids));
      }
    } else {
      // Left a multi-center role (or never was one): clear stale mappings.
      await db.prepare('DELETE FROM user_centers WHERE user_id=?').run(Number(req.params.id));
    }
    await saveDocuments(Number(req.params.id), req.files, req.body.doc_labels);
    res.json({ message: 'User updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /users/:id/reset-password — reset back to the default password (forces change at next login)
router.put('/:id/reset-password', requireRole('admin'), async (req, res) => {
  try {
    const u = await db.prepare('SELECT id FROM users WHERE id=?').get(req.params.id);
    if (!u) return res.status(404).json({ error: 'User not found' });
    await db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?').run(bcrypt.hashSync(DEFAULT_PASSWORD, 10), req.params.id);
    res.json({ message: 'Password reset', default_password: DEFAULT_PASSWORD });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /users/:id/audit — recent changes made to this user (from the audit log)
router.get('/:id/audit', requireRole('admin'), async (req, res) => {
  try {
    const rows = await db.prepare(`SELECT user_email as by_email, action, details, created_at
      FROM audit_logs WHERE resource='users' AND resource_id=? ORDER BY created_at DESC LIMIT 15`).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /users/:id/documents — list a user's documents
router.get('/:id/documents', requireRole('admin'), async (req, res) => {
  try {
    await ensureCols();
    const rows = await db.prepare('SELECT id, label, file_name, uploaded_at FROM user_documents WHERE user_id=? ORDER BY id').all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /users/:id/documents/:docId — download one document
router.get('/:id/documents/:docId', requireRole('admin'), async (req, res) => {
  try {
    await ensureCols();
    const d = await db.prepare('SELECT * FROM user_documents WHERE id=? AND user_id=?').get(req.params.docId, req.params.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    const p = path.join(DOC_DIR, d.stored_name);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'File missing on server' });
    res.download(p, d.file_name);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /users/:id/documents/:docId — remove a document
router.delete('/:id/documents/:docId', requireRole('admin'), async (req, res) => {
  try {
    await ensureCols();
    const d = await db.prepare('SELECT * FROM user_documents WHERE id=? AND user_id=?').get(req.params.docId, req.params.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    try { fs.unlinkSync(path.join(DOC_DIR, d.stored_name)); } catch (e) {}
    await db.prepare('DELETE FROM user_documents WHERE id=?').run(req.params.docId);
    res.json({ message: 'Document deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

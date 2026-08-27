const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate } = require('../middleware/auth');
const { loadMatrix, PERMS } = require('../middleware/perm');

let multer;
try { multer = require('multer'); } catch (e) {}
const memUpload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }) : null;
const photoMw = memUpload ? memUpload.single('photo') : (req, res, next) => next();
const docMw = memUpload ? memUpload.single('document') : (req, res, next) => next();

// Resolved in lib/paths.js so the flat and nested copies of this file are
// byte-identical — see the header there. mkdir also happens in that module.
const { PHOTO_DIR, DOC_DIR } = require('../lib/paths');

const router = express.Router();
const SECRET = require('../lib/secret');

// One-time idempotent migration for profile photo support
let _profMigrated = false;
async function ensureProfileCols() {
  if (_profMigrated) return;
  await db.exec("ALTER TABLE users ADD COLUMN IF NOT EXISTS photo TEXT");
  await db.exec(`CREATE TABLE IF NOT EXISTS user_documents (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    file_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    uploaded_at TEXT
  )`);
  _profMigrated = true;
}

function validate(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(400).json({ error: errors.array()[0].msg });
    return false;
  }
  return true;
}

router.post('/login',
  body('email').isEmail().normalizeEmail({ gmail_remove_dots: false }).withMessage('Valid email required'),
  body('password').isLength({ min: 4 }).withMessage('Password too short'),
  async (req, res) => {
    if (!validate(req, res)) return;
    try {
      const { email, password } = req.body;
      const user = await db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!user) return res.status(401).json({ error: 'Invalid credentials' });
      // Account lockout: 5 wrong passwords locks the account for 15 minutes
      if (user.locked_until && new Date(user.locked_until) > new Date()) {
        const mins = Math.ceil((new Date(user.locked_until) - new Date()) / 60000);
        return res.status(403).json({ error: 'Account locked due to repeated failed logins. Try again in ' + mins + ' minute' + (mins > 1 ? 's' : '') + '.' });
      }
      const valid = bcrypt.compareSync(password, user.password_hash);
      if (!valid) {
        const attempts = (Number(user.failed_attempts) || 0) + 1;
        if (attempts >= 5) {
          const until = new Date(Date.now() + 15 * 60 * 1000).toISOString();
          await db.prepare('UPDATE users SET failed_attempts=0, locked_until=? WHERE id=?').run(until, user.id);
          return res.status(403).json({ error: 'Too many failed attempts. Account locked for 15 minutes.' });
        }
        await db.prepare('UPDATE users SET failed_attempts=? WHERE id=?').run(attempts, user.id);
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      if (user.status === 'inactive') return res.status(403).json({ error: 'Your account is inactive. Please contact the administrator.' });
      await db.prepare("UPDATE users SET last_login=to_char(now(),'YYYY-MM-DD HH24:MI:SS'), failed_attempts=0, locked_until=NULL WHERE id=?").run(user.id);
      const token = jwt.sign(
        { id: user.id, name: user.name, email: user.email, role: user.role },
        SECRET,
        { expiresIn: '8h' }
      );
      res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role, must_change_password: user.must_change_password ? 1 : 0 } });
    } catch (e) {
      res.status(500).json({ error: 'Login failed' });
    }
  }
);

// POST /api/auth/change-password — change own password (also clears the force-change flag)
router.post('/change-password', authenticate, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    if (!current_password || !new_password) return res.status(400).json({ error: 'Current and new password are required' });
    const user = await db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    if (!user) return res.status(401).json({ error: 'User not found' });
    if (!bcrypt.compareSync(current_password, user.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    if (new_password.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
    if (!/[a-zA-Z]/.test(new_password) || !/[0-9]/.test(new_password)) {
      return res.status(400).json({ error: 'New password must contain at least one letter and one number' });
    }
    if (new_password === current_password) return res.status(400).json({ error: 'New password must be different from the current password' });
    if (new_password === 'User@123') return res.status(400).json({ error: 'You cannot reuse the default password' });
    await db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?')
      .run(bcrypt.hashSync(new_password, 10), req.user.id);
    res.json({ message: 'Password changed successfully' });
  } catch (e) {
    res.status(500).json({ error: 'Password change failed' });
  }
});

// POST /api/auth/refresh - exchange a still-valid token for a fresh one (resets 8h window)
router.post('/refresh', authenticate, async (req, res) => {
  try {
    const user = await db.prepare('SELECT id, name, email, role, must_change_password FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(401).json({ error: 'User not found' });
    const token = jwt.sign(
      { id: user.id, name: user.name, email: user.email, role: user.role },
      SECRET,
      { expiresIn: '8h' }
    );
    res.json({ token, must_change_password: user.must_change_password ? 1 : 0 });
  } catch(e) {
    res.status(500).json({ error: 'Refresh failed' });
  }
});

router.get('/me', authenticate, async (req, res) => {
  await ensureProfileCols();
  const user = await db.prepare(
    `SELECT u.id, u.name, u.email, u.phone, u.role, u.status, u.created_at, u.last_login, u.center_id,
            c.name AS center_name, (u.photo IS NOT NULL) AS has_photo
     FROM users u LEFT JOIN centers c ON u.center_id = c.id
     WHERE u.id = ?`).get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Effective permissions for THIS user's role, so the UI can hide what the
  // server would refuse anyway (sidebar nav, action buttons). Same matrix the
  // requirePerm() guards read, so UI and enforcement can't drift apart.
  // Admin is allowed everything by requirePerm(), so report that here too.
  const perms = {};
  const matrix = await loadMatrix();
  for (const p of PERMS) {
    perms[p.key] = user.role === 'admin' ? true : !!(matrix[p.key] && matrix[p.key][user.role]);
  }
  // Is this user named as the owner of any enquiry form? An owner may open
  // their own form read-only WITHOUT the view_forms tick (see the ownership
  // block in routes/forms.js), so the sidebar needs to know to show them the
  // Forms tab — perms.view_forms alone would hide it and leave them with a
  // form they own and no way to reach it. Only asked when the tick is missing,
  // and `forms` is a handful of rows.
  let owns_forms = false;
  if (!perms.view_forms) {
    try {
      const rows = await db.prepare('SELECT settings FROM forms').all();
      owns_forms = rows.some(r => {
        try { return Number(JSON.parse(r.settings || '{}').owner_id) === user.id; }
        catch (e) { return false; }
      });
    } catch (e) { /* table missing on an old DB — no ownership, tab stays hidden */ }
  }
  res.json({ ...user, perms, owns_forms });
});

// ── Profile photo (self-service) ──────────────────────────────────────────────

// POST /api/auth/me/photo — upload/replace own profile photo (images only, max 2MB)
router.post('/me/photo', authenticate, photoMw, async (req, res) => {
  try {
    await ensureProfileCols();
    if (!memUpload) return res.status(503).json({ error: 'File uploads unavailable: run npm install multer' });
    if (!req.file) return res.status(400).json({ error: 'No photo uploaded' });
    if (!/^image\/(png|jpe?g|webp|gif)$/i.test(req.file.mimetype || '')) {
      return res.status(400).json({ error: 'Photo must be a PNG, JPG, WEBP or GIF image' });
    }
    if (req.file.size > 2 * 1024 * 1024) return res.status(400).json({ error: 'Photo must be under 2MB' });
    const ext = (req.file.mimetype.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const stored = 'u' + req.user.id + '_' + Date.now() + '.' + ext;
    // Remove the previous photo file so orphans don't pile up
    const old = await db.prepare('SELECT photo FROM users WHERE id=?').get(req.user.id);
    if (old && old.photo) { try { fs.unlinkSync(path.join(PHOTO_DIR, old.photo)); } catch (e) {} }
    fs.writeFileSync(path.join(PHOTO_DIR, stored), req.file.buffer);
    await db.prepare('UPDATE users SET photo=? WHERE id=?').run(stored, req.user.id);
    res.json({ message: 'Photo updated' });
  } catch (e) {
    res.status(500).json({ error: 'Photo upload failed' });
  }
});

// GET /api/auth/me/photo — fetch own profile photo (frontend loads it as a blob)
router.get('/me/photo', authenticate, async (req, res) => {
  try {
    await ensureProfileCols();
    const u = await db.prepare('SELECT photo FROM users WHERE id=?').get(req.user.id);
    if (!u || !u.photo) return res.status(404).json({ error: 'No photo' });
    const p = path.join(PHOTO_DIR, u.photo);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'No photo' });
    res.sendFile(p);
  } catch (e) {
    res.status(500).json({ error: 'Could not load photo' });
  }
});

// DELETE /api/auth/me/photo — remove own profile photo (falls back to initials)
router.delete('/me/photo', authenticate, async (req, res) => {
  try {
    await ensureProfileCols();
    const u = await db.prepare('SELECT photo FROM users WHERE id=?').get(req.user.id);
    if (u && u.photo) { try { fs.unlinkSync(path.join(PHOTO_DIR, u.photo)); } catch (e) {} }
    await db.prepare('UPDATE users SET photo=NULL WHERE id=?').run(req.user.id);
    res.json({ message: 'Photo removed' });
  } catch (e) {
    res.status(500).json({ error: 'Could not remove photo' });
  }
});

// ── My documents (self-service; same store the admin User Management uses) ────

// GET /api/auth/me/documents — list own documents
router.get('/me/documents', authenticate, async (req, res) => {
  try {
    await ensureProfileCols();
    const rows = await db.prepare('SELECT id, label, file_name, uploaded_at FROM user_documents WHERE user_id=? ORDER BY id').all(req.user.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/auth/me/documents/:docId — download own document
router.get('/me/documents/:docId', authenticate, async (req, res) => {
  try {
    await ensureProfileCols();
    const d = await db.prepare('SELECT * FROM user_documents WHERE id=? AND user_id=?').get(req.params.docId, req.user.id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    const p = path.join(DOC_DIR, d.stored_name);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'File missing on server' });
    res.download(p, d.file_name);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/auth/me/documents — upload one document for yourself (max 5MB)
router.post('/me/documents', authenticate, docMw, async (req, res) => {
  try {
    await ensureProfileCols();
    if (!memUpload) return res.status(503).json({ error: 'File uploads unavailable: run npm install multer' });
    if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
    const label = String(req.body?.label || '').trim() || (req.file.originalname || 'Document');
    const safe = (req.file.originalname || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    const stored = 'u' + req.user.id + '_' + Date.now() + '_0_' + safe;
    fs.writeFileSync(path.join(DOC_DIR, stored), req.file.buffer);
    await db.prepare(`INSERT INTO user_documents (user_id, label, file_name, stored_name, uploaded_at)
      VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`).run(req.user.id, label, safe, stored);
    res.json({ message: 'Document uploaded' });
  } catch (e) { res.status(500).json({ error: 'Document upload failed' }); }
});

// PUT /api/auth/me — update own profile (name + phone only; email/role/center are admin-managed)
router.put('/me', authenticate, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const phone = String(req.body?.phone || '').trim();
    if (!name || name.length < 2) return res.status(400).json({ error: 'Name must be at least 2 characters' });
    if (name.length > 100) return res.status(400).json({ error: 'Name is too long' });
    if (phone && !/^[0-9+\-\s]{7,15}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number' });
    await db.prepare('UPDATE users SET name=?, phone=? WHERE id=?').run(name, phone || null, req.user.id);
    // Issue a fresh token so the displayed name stays in sync everywhere
    const user = await db.prepare('SELECT id, name, email, role FROM users WHERE id=?').get(req.user.id);
    const token = jwt.sign({ id: user.id, name: user.name, email: user.email, role: user.role }, SECRET, { expiresIn: '8h' });
    res.json({ message: 'Profile updated', token, user });
  } catch (e) {
    res.status(500).json({ error: 'Profile update failed' });
  }
});

module.exports = router;

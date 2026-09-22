const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate } = require('../middleware/auth');
const { loadMatrix, PERMS } = require('../middleware/perm');
const { sendEmail } = require('../notifications');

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

// ── Forgot password (self-service reset by emailed link) ──────────────────────
//
// Before this, the only way out of a forgotten password was
// PUT /users/:id/reset-password, which an admin has to run. Someone locked out
// at 9pm waited until morning.
//
// Shape of the flow:
//   1. POST /forgot-password {email}      → always 200, emails a link if the account exists
//   2. GET  /reset-password/:token        → is this link still good? (so the UI can say
//                                           "expired" before asking for a password)
//   3. POST /reset-password {token, new_password}
//
// The token is 32 random bytes; only its SHA-256 is stored, so the plaintext
// lives solely in the one email. Links last 30 minutes and are single use.

const RESET_TTL_MIN = 30;
// Per-account ceiling on emails. Stops a "forgot password" button from being
// used to flood someone's inbox — the IP limiter in server.js can't see that
// ten different IPs are all targeting one address.
const RESET_MAX_PER_WINDOW = 3;
const RESET_WINDOW_MIN = 15;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// Every instant here is written and compared by the DATABASE, never by Node.
// The connection is pinned to Asia/Kolkata and the whole schema stores instants
// as plain 'YYYY-MM-DD HH:MM:SS' TEXT (see migrations/0003) — so a
// `new Date().toISOString()` would be both the wrong format and 5h30m adrift,
// and a link would expire half a day early or late. Same format on both sides
// also means the expiry test is a plain string comparison that sorts correctly.
const TS = "'YYYY-MM-DD HH24:MI:SS'";
const NOW = `to_char(now(), ${TS})`;
const NOW_PLUS = (min) => `to_char(now() + interval '${Number(min)} minutes', ${TS})`;
const NOW_MINUS = (min) => `to_char(now() - interval '${Number(min)} minutes', ${TS})`;

// Where the emailed link should point. APP_URL wins when set; otherwise trust the
// proxy headers, because in production Express sits behind one and would
// otherwise advertise its own http://internal-host.
function appOrigin(req) {
  if (process.env.APP_URL) return String(process.env.APP_URL).replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
  return `${proto}://${host}`;
}

function resetEmailHtml(name, link) {
  return `<div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#0f172a">
    <h2 style="margin:0 0 4px;font-size:20px">Reset your Rooman ERP password</h2>
    <p style="color:#475569;font-size:14px;line-height:1.6;margin:16px 0">
      Hi ${escapeHtml(name || 'there')},<br><br>
      We received a request to reset the password for this account. Click the button
      below to choose a new one. This link works once and expires in
      ${RESET_TTL_MIN} minutes.
    </p>
    <p style="margin:24px 0">
      <a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 26px;border-radius:8px;font-weight:600;font-size:14px">Set a new password</a>
    </p>
    <p style="color:#64748b;font-size:12px;line-height:1.6;margin:16px 0">
      If the button doesn't work, paste this into your browser:<br>
      <span style="word-break:break-all;color:#4f46e5">${link}</span>
    </p>
    <p style="color:#64748b;font-size:12px;line-height:1.6;border-top:1px solid #e2e8f0;padding-top:14px;margin-top:22px">
      Didn't ask for this? You can ignore this email — your password stays as it is,
      and the link above will expire on its own.
    </p>
  </div>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// Shared password policy — identical to POST /change-password above, so a
// password set by link can't be weaker than one set from inside the app.
function passwordComplaint(pw) {
  if (!pw || pw.length < 8) return 'New password must be at least 8 characters';
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return 'New password must contain at least one letter and one number';
  if (pw === 'User@123') return 'You cannot reuse the default password';
  return null;
}

// POST /api/auth/forgot-password — email a reset link.
//
// ALWAYS answers 200 with the same sentence, whether or not the address is
// registered. Saying "no such user" would turn this into a free tool for
// discovering who holds a Rooman account — the login page is reachable from the
// public internet, so that list would be a ready-made phishing target.
//
// The sentence is worded conditionally ("if an account exists") rather than as a
// confirmation ("a link is on its way"), because the earlier wording read like
// success and left people believing an unregistered address had been accepted.
// It must stay a statement about a CONDITION, never about what we actually did.
router.post('/forgot-password',
  body('email').isEmail().normalizeEmail({ gmail_remove_dots: false }).withMessage('Valid email required'),
  async (req, res) => {
    if (!validate(req, res)) return;
    const generic = { message: 'If an account exists for this email, a reset link has been sent to it. Check your inbox and spam folder.' };
    try {
      const email = req.body.email;
      const user = await db.prepare('SELECT id, name, email, status FROM users WHERE email = ?').get(email);
      // Unknown address, or a disabled account (which must go through an admin,
      // not re-enable itself by email) — answer as if we sent something.
      if (!user || user.status === 'inactive') return res.json(generic);

      const recent = await db.prepare(
        `SELECT COUNT(*) AS n FROM password_resets
         WHERE user_id = ? AND created_at > ${NOW_MINUS(RESET_WINDOW_MIN)}`
      ).get(user.id);
      if (Number(recent && recent.n) >= RESET_MAX_PER_WINDOW) return res.json(generic);

      // Only the newest link should work: retire any still-live ones first, so a
      // user who clicks "resend" three times isn't leaving three usable keys out
      // in their inbox.
      await db.prepare(
        `UPDATE password_resets SET used_at = ${NOW} WHERE user_id = ? AND used_at IS NULL`
      ).run(user.id);

      const token = crypto.randomBytes(32).toString('hex');
      await db.prepare(
        `INSERT INTO password_resets (user_id, token_hash, expires_at, requested_ip, created_at)
         VALUES (?, ?, ${NOW_PLUS(RESET_TTL_MIN)}, ?, ${NOW})`
      ).run(user.id, sha256(token), String(req.ip || '').slice(0, 64));

      const link = `${appOrigin(req)}/dashboard?reset_token=${token}`;
      // Awaited so a transport failure is logged to sent_emails before we reply,
      // but its result is deliberately not reflected in the response — see the
      // enumeration note above.
      await sendEmail(user.email, 'Reset your Rooman ERP password',
        resetEmailHtml(user.name, link), null, { module: 'password-reset' });

      res.json(generic);
    } catch (e) {
      console.error('[forgot-password]', e.message);
      // Even a server-side failure answers generically; the user is told to check
      // their inbox and will simply try again if nothing arrives.
      res.json(generic);
    }
  }
);

// Looks a token up and returns its row only if it is unused and unexpired.
async function liveResetRow(token) {
  if (!token || !/^[a-f0-9]{64}$/i.test(String(token))) return null;
  return await db.prepare(
    `SELECT * FROM password_resets
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > ${NOW}`
  ).get(sha256(token)) || null;
}

// GET /api/auth/reset-password/:token — is this link still usable?
// Lets the page say "this link has expired" up front instead of after the user
// has typed a new password twice.
router.get('/reset-password/:token', async (req, res) => {
  try {
    const row = await liveResetRow(req.params.token);
    if (!row) return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
    const user = await db.prepare('SELECT email FROM users WHERE id = ?').get(row.user_id);
    if (!user) return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
    res.json({ valid: true, email: user.email });
  } catch (e) {
    res.status(500).json({ error: 'Could not check that link' });
  }
});

// POST /api/auth/reset-password — redeem the link and set the new password.
router.post('/reset-password', async (req, res) => {
  try {
    const { token, new_password } = req.body || {};
    const row = await liveResetRow(token);
    if (!row) return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });

    const complaint = passwordComplaint(new_password);
    if (complaint) return res.status(400).json({ error: complaint });

    const user = await db.prepare('SELECT id, email, password_hash FROM users WHERE id = ?').get(row.user_id);
    if (!user) return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
    if (bcrypt.compareSync(new_password, user.password_hash)) {
      return res.status(400).json({ error: 'New password must be different from your current password' });
    }

    const hash = bcrypt.hashSync(new_password, 10);
    // Completing a reset also clears the lockout — the whole point is that the
    // person could not remember the password, so the five failed attempts that
    // locked them out are exactly what brought them here. must_change_password
    // is cleared too: they have just chosen this password themselves, so the
    // forced-change card would be asking them to change it again immediately.
    try {
      await db.prepare(
        'UPDATE users SET password_hash = ?, must_change_password = 0, failed_attempts = 0, locked_until = NULL WHERE id = ?'
      ).run(hash, user.id);
    } catch (e) {
      // A database that predates those three columns (see migrations/README.md —
      // they were added straight to production) still gets the password change.
      await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, user.id);
    }

    // Burn the link. Kept as a row, not deleted, so there is a record of the reset.
    await db.prepare(`UPDATE password_resets SET used_at = ${NOW} WHERE id = ?`).run(row.id);

    res.json({ message: 'Password updated. You can sign in with your new password.' });
  } catch (e) {
    console.error('[reset-password]', e.message);
    res.status(500).json({ error: 'Could not reset your password. Please request a new link.' });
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

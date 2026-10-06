const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { resolveCode } = require('../codegen');
const { emailConfig, verifyEmail } = require('../notifications');
// GET routes for centers and courses are public (lookup data only)
// Write routes below use requireRole which includes authenticate

// ── CENTERS ──────────────────────────────────────────
router.get('/centers', async (req, res) => {
  try {
    const centers = await db.prepare(`
      SELECT c.*, COUNT(DISTINCT b.id) AS active_batches
      FROM centers c
      LEFT JOIN batches b ON b.center_id = c.id AND b.status = 'active'
      GROUP BY c.id ORDER BY c.name
    `).all();
    res.json(centers);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/centers', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { name, code, city, state, type, tier, discount_type, discount_value,
      bank_name, bank_account_name, bank_account_number, bank_ifsc, bank_upi } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });
    // Auto-generate the center code from the name + today's date + running count.
    // A manually-typed unique code is still respected (override).
    const finalCode = await resolveCode({ table: 'centers', prefix: name, provided: code, fromName: true });
    const dType = discount_type === 'flat' ? 'flat' : 'percent';
    const dVal = Number(discount_value) || 0;
    const r = await db.prepare(
      `INSERT INTO centers (name,code,city,state,type,tier,discount_type,discount_value,
        bank_name,bank_account_name,bank_account_number,bank_ifsc,bank_upi)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(name, finalCode, city||null, state||null, type||'offline',
      tier||null, dType, dVal,
      bank_name||null, bank_account_name||null, bank_account_number||null, bank_ifsc||null, bank_upi||null);
    res.json({ id: r.lastInsertRowid, message: 'Center added' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/centers/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { name, code, city, state, type, tier, discount_type, discount_value,
      bank_name, bank_account_name, bank_account_number, bank_ifsc, bank_upi } = req.body;
    const dType = discount_type === 'flat' ? 'flat' : 'percent';
    const dVal = Number(discount_value) || 0;
    const r = await db.prepare(
      `UPDATE centers SET name=?,code=?,city=?,state=?,type=?,tier=?,discount_type=?,discount_value=?,
        bank_name=?,bank_account_name=?,bank_account_number=?,bank_ifsc=?,bank_upi=? WHERE id=?`
    ).run(name, code, city||null, state||null, type||'offline',
      tier||null, dType, dVal,
      bank_name||null, bank_account_name||null, bank_account_number||null, bank_ifsc||null, bank_upi||null,
      req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Center not found' });
    res.json({ message: 'Center updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── COURSES ──────────────────────────────────────────
router.get('/courses', async (req, res) => {
  try {
    const courses = await db.prepare(`
      SELECT c.*, COUNT(DISTINCT b.id) AS active_batches,
        COALESCE(
          json_agg(DISTINCT jsonb_build_object('id', m.id, 'name', m.name)) FILTER (WHERE m.id IS NOT NULL),
          '[]'
        ) AS modules
      FROM courses c
      LEFT JOIN batches b ON b.course_id = c.id AND b.status = 'active'
      LEFT JOIN course_modules cm ON cm.course_id = c.id
      LEFT JOIN modules m ON m.id = cm.module_id
      GROUP BY c.id ORDER BY c.name
    `).all();
    res.json(courses);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/courses', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { name, description, total_sessions, fee_amount, code } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });
    const finalCode = await resolveCode({ table: 'courses', prefix: name, provided: code, fromName: true });
    const r = await db.prepare('INSERT INTO courses (name,description,total_sessions,fee_amount,status,code) VALUES (?,?,?,?,?,?)').run(name, description||null, total_sessions||null, fee_amount||null, 'active', finalCode);
    res.json({ id: r.lastInsertRowid, code: finalCode, message: 'Course added' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/courses/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { name, description, total_sessions, fee_amount, status } = req.body;
    const r = await db.prepare('UPDATE courses SET name=?,description=?,total_sessions=?,fee_amount=?,status=? WHERE id=?').run(name, description||null, total_sessions||null, fee_amount||null, status||'active', req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Course not found' });
    res.json({ message: 'Course updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── MODULES (master catalog, managed from Settings → Modules) ──
router.get('/modules', async (req, res) => {
  try {
    const modules = await db.prepare(`
      SELECT m.*, COUNT(DISTINCT cm.course_id) AS course_count
      FROM modules m
      LEFT JOIN course_modules cm ON cm.module_id = m.id
      GROUP BY m.id ORDER BY m.name
    `).all();
    res.json(modules);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/modules', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    const hours = Number(req.body.hours);
    const status = req.body.status || 'active';
    if (!name) return res.status(400).json({ error: 'Module name is required' });
    if (!hours || hours <= 0) return res.status(400).json({ error: 'Number of hours is required' });
    if (!['active','inactive'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const finalCode = await resolveCode({ table: 'modules', prefix: name, provided: req.body.code, fromName: true });
    const r = await db.prepare('INSERT INTO modules (name, hours, status, code) VALUES (?,?,?,?)').run(name, hours, status, finalCode);
    res.json({ id: r.lastInsertRowid, code: finalCode, message: 'Module added' });
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'A module with this name already exists' });
    res.status(500).json({ error: e.message });
  }
});

router.put('/modules/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    const hours = Number(req.body.hours);
    const status = req.body.status || 'active';
    if (!name) return res.status(400).json({ error: 'Module name is required' });
    if (!hours || hours <= 0) return res.status(400).json({ error: 'Number of hours is required' });
    if (!['active','inactive'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const r = await db.prepare('UPDATE modules SET name=?, hours=?, status=? WHERE id=?').run(name, hours, status, req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Module not found' });
    res.json({ message: 'Module updated' });
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'A module with this name already exists' });
    res.status(500).json({ error: e.message });
  }
});

router.delete('/modules/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    // Guard: block deletion while the module is still referenced by courses or syllabi,
    // so batch module→trainer assignments never point at a vanished module.
    const inCourses = (await db.prepare('SELECT COUNT(*) AS cnt FROM course_modules WHERE module_id=?').get(req.params.id)).cnt;
    if (Number(inCourses) > 0) {
      return res.status(400).json({ error: 'This module is used by ' + inCourses + ' course(s). Remove it from those courses first.' });
    }
    const inSyllabus = (await db.prepare('SELECT COUNT(*) AS cnt FROM syllabus_modules WHERE master_module_id=?').get(req.params.id)).cnt;
    if (Number(inSyllabus) > 0) {
      return res.status(400).json({ error: 'This module is linked to ' + inSyllabus + ' course syllabus module(s). Remove those syllabus modules first.' });
    }
    await db.prepare('DELETE FROM modules WHERE id=?').run(req.params.id);
    res.json({ message: 'Module deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── COURSE-MODULES (mirrors center-courses join pattern) ──
router.get('/course-modules', async (req, res) => {
  try {
    const { course_id } = req.query;
    let rows;
    if (course_id) {
      rows = await db.prepare('SELECT cm.*, m.name as module_name FROM course_modules cm JOIN modules m ON m.id=cm.module_id WHERE cm.course_id=?').all(course_id);
    } else {
      rows = await db.prepare('SELECT cm.*, m.name as module_name, c.name as course_name FROM course_modules cm JOIN modules m ON m.id=cm.module_id JOIN courses c ON c.id=cm.course_id').all();
    }
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/course-modules/course/:course_id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { course_id } = req.params;
    const moduleIds = Array.isArray(req.body.module_ids) ? req.body.module_ids : [];
    await db.prepare('DELETE FROM course_modules WHERE course_id=?').run(course_id);
    const ins = db.prepare('INSERT INTO course_modules (course_id, module_id) VALUES (?,?)');
    for (const moduleId of moduleIds) await ins.run(course_id, moduleId);
    res.json({ message: 'Modules saved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── NOTIFICATION TEMPLATES ───────────────────────────
router.get('/notification-templates', async (req, res) => {
  try {
    res.json(await db.prepare('SELECT * FROM notification_templates ORDER BY channel, name').all());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/notification-templates/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { name, channel, subject, body, is_active } = req.body;
    const now = nowIST();
    const r = await db.prepare('UPDATE notification_templates SET name=?,channel=?,subject=?,body=?,is_active=?,updated_at=? WHERE id=?').run(name, channel, subject||null, body, is_active===false?0:1, now, req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Template not found' });
    res.json({ message: 'Template updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── INTEGRATIONS (app_settings) ──────────────────────
// Groups for display
const INTEGRATION_GROUPS = {
  email:     ['EMAIL_HOST','EMAIL_PORT','EMAIL_USER','EMAIL_PASS','EMAIL_FROM_NAME'],
  whatsapp:  ['WATI_API_URL','WATI_API_TOKEN'],
  sms:       ['SMS_PROVIDER','SMS_API_KEY','SMS_SENDER_ID'],
  google_meet: ['GOOGLE_CALENDAR_CLIENT_ID','GOOGLE_CALENDAR_CLIENT_SECRET','GOOGLE_CALENDAR_REFRESH_TOKEN','GOOGLE_CALENDAR_ID'],
  payment:   ['RAZORPAY_KEY_ID','RAZORPAY_KEY_SECRET'],
  digilocker:['DIGILOCKER_CLIENT_ID','DIGILOCKER_CLIENT_SECRET'],
  moodle:    ['MOODLE_URL','MOODLE_TOKEN'],
  exotel:    ['EXOTEL_SID','EXOTEL_API_KEY','EXOTEL_API_TOKEN','EXOTEL_CALLER_ID','EXOTEL_SUBDOMAIN']
};

// Email settings live ONLY in the server .env (see the note in notifications.js). They
// are shown here read-only, never stored, and any EMAIL_* rows still in app_settings from
// before are ignored: a copy in the database is what let this page and the real sender
// disagree about which account was in use.
const EMAIL_KEYS = INTEGRATION_GROUPS.email;
const isEmailKey = k => EMAIL_KEYS.includes(k);
const EMAIL_ENV_ONLY = 'Email settings are not saved from this page. They come from the server .env file '
  + '(' + EMAIL_KEYS.join(', ') + '); change them there and recreate the container.';

router.get('/integrations', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const rows = await db.prepare('SELECT key, value FROM app_settings').all();
    const settings = {};
    rows.forEach(r => { if (!isEmailKey(r.key)) settings[r.key] = r.value; });

    // Mask secrets in response
    const masked = { ...settings };
    ['WATI_API_TOKEN','SMS_API_KEY','GOOGLE_CALENDAR_CLIENT_SECRET','GOOGLE_CALENDAR_REFRESH_TOKEN','RAZORPAY_KEY_SECRET','DIGILOCKER_CLIENT_SECRET','MOODLE_TOKEN','EXOTEL_API_TOKEN'].forEach(k => {
      if (masked[k]) masked[k] = masked[k].slice(0,4) + '•'.repeat(Math.max(0, masked[k].length - 4));
    });

    // The values the ERP is actually sending with. No characters of the password are
    // revealed, not even the first few that the other secrets above show.
    const email = emailConfig();
    masked.EMAIL_HOST = email.EMAIL_HOST;
    masked.EMAIL_PORT = email.EMAIL_PORT;
    masked.EMAIL_USER = email.EMAIL_USER;
    masked.EMAIL_FROM_NAME = email.EMAIL_FROM_NAME;
    masked.EMAIL_PASS = email.passSet ? '••••••••' : '';

    // Build connection status per group
    const status = {};
    status.email      = email.configured;
    status.whatsapp   = !!(settings.WATI_API_URL && settings.WATI_API_TOKEN);
    status.sms        = !!(settings.SMS_PROVIDER && settings.SMS_API_KEY);
    status.google_meet = !!(settings.GOOGLE_CALENDAR_CLIENT_ID && settings.GOOGLE_CALENDAR_CLIENT_SECRET && settings.GOOGLE_CALENDAR_REFRESH_TOKEN);
    status.payment    = !!(settings.RAZORPAY_KEY_ID && settings.RAZORPAY_KEY_SECRET);
    status.digilocker = !!(settings.DIGILOCKER_CLIENT_ID && settings.DIGILOCKER_CLIENT_SECRET);
    status.moodle     = !!(settings.MOODLE_URL && settings.MOODLE_TOKEN);
    status.exotel     = !!(settings.EXOTEL_SID && settings.EXOTEL_API_KEY && settings.EXOTEL_API_TOKEN);

    res.json({ settings: masked, status, env_managed: EMAIL_KEYS });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/integrations', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const allowed = Object.values(INTEGRATION_GROUPS).flat().filter(k => !isEmailKey(k));
    const updates = Object.entries(req.body).filter(([k]) => allowed.includes(k));
    if (updates.length === 0) {
      // Say why, rather than "No valid keys", to anyone still posting the old email form.
      if (Object.keys(req.body).some(isEmailKey)) return res.status(400).json({ error: EMAIL_ENV_ONLY });
      return res.status(400).json({ error: 'No valid keys provided' });
    }

    const stmt = db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");
    for (const [k, v] of updates) {
      // Don't overwrite secrets if client sends masked value (contains •)
      if (v && v.includes('•')) continue;
      await stmt.run(k, v || '');
    }

    // Reload env vars for live effect. Never the EMAIL_* keys: a stale database row must
    // not overwrite the environment that is the email settings' only source.
    const rows = await db.prepare('SELECT key,value FROM app_settings').all();
    rows.forEach(r => {
      if (r.value && !isEmailKey(r.key)) process.env[r.key] = r.value;
    });

    res.json({ message: 'Integration settings saved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── CALL CONFIGURATION (Exotel virtual numbers) ──────────────────────────────
// A virtual number (ExoPhone) has a Team/Label and a set of assigned users.
// When an assigned user clicks "Call" on a lead, Exotel rings that user's OWN
// phone first (pulled from their profile), then dials the lead, showing this
// virtual number as the Caller ID. So each team/agent calls out on the virtual
// number they're assigned to.
async function ensureVirtualNumberTables() {
  await db.exec(`CREATE TABLE IF NOT EXISTS call_virtual_numbers (
    id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    label TEXT NOT NULL,
    number TEXT NOT NULL,
    active BOOLEAN DEFAULT TRUE,
    created_at TEXT
  )`);
  await db.exec(`CREATE TABLE IF NOT EXISTS call_number_users (
    virtual_number_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (virtual_number_id, user_id)
  )`);
}

// Fetch a virtual number's assigned users as [{id, name}].
async function assigneesFor(vnId) {
  return await db.prepare(`
    SELECT u.id, u.name FROM call_number_users cnu
    JOIN users u ON u.id = cnu.user_id
    WHERE cnu.virtual_number_id = ? ORDER BY u.name
  `).all(vnId);
}

// GET /settings/virtual-numbers — all configured numbers (+assignees), the list
// of assignable users, and whether Exotel credentials are set.
router.get('/virtual-numbers', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    await ensureVirtualNumberTables();
    const numbers = await db.prepare('SELECT * FROM call_virtual_numbers ORDER BY id').all();
    for (const n of numbers) { n.assignees = await assigneesFor(n.id); }
    const users = await db.prepare("SELECT id, name, email, role FROM users WHERE role NOT IN ('student','parent') ORDER BY name").all();
    const exotelReady = !!(process.env.EXOTEL_SID && process.env.EXOTEL_API_KEY && process.env.EXOTEL_API_TOKEN);
    res.json({ numbers, users, exotel_ready: exotelReady });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Shared validate + assignee-replace helper.
async function saveAssignees(vnId, userIds) {
  await db.prepare('DELETE FROM call_number_users WHERE virtual_number_id=?').run(vnId);
  const ids = Array.isArray(userIds) ? [...new Set(userIds.map(x => parseInt(x, 10)).filter(Boolean))] : [];
  for (const uid of ids) {
    try { await db.prepare('INSERT INTO call_number_users (virtual_number_id, user_id) VALUES (?, ?)').run(vnId, uid); } catch (e) {}
  }
}

// POST /settings/virtual-numbers — add a virtual number.
router.post('/virtual-numbers', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    await ensureVirtualNumberTables();
    const label = (req.body && req.body.label || '').trim();
    const number = (req.body && req.body.number || '').trim();
    if (!label) return res.status(400).json({ error: 'Team / Label is required' });
    if (number.replace(/\D/g, '').length < 5) return res.status(400).json({ error: 'Enter a valid virtual number' });
    const r = await db.prepare("INSERT INTO call_virtual_numbers (label, number, active, created_at) VALUES (?, ?, TRUE, to_char(now(),'YYYY-MM-DD HH24:MI:SS'))").run(label, number);
    const vnId = r.lastInsertRowid;
    await saveAssignees(vnId, req.body && req.body.user_ids);
    res.status(201).json({ message: 'Virtual number added', id: vnId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /settings/virtual-numbers/:id — edit label/number/assignees.
router.put('/virtual-numbers/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    await ensureVirtualNumberTables();
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    const vn = await db.prepare('SELECT id FROM call_virtual_numbers WHERE id=?').get(id);
    if (!vn) return res.status(404).json({ error: 'Virtual number not found' });
    const label = (req.body && req.body.label || '').trim();
    const number = (req.body && req.body.number || '').trim();
    if (!label) return res.status(400).json({ error: 'Team / Label is required' });
    if (number.replace(/\D/g, '').length < 5) return res.status(400).json({ error: 'Enter a valid virtual number' });
    const active = req.body && req.body.active === false ? false : true;
    await db.prepare('UPDATE call_virtual_numbers SET label=?, number=?, active=? WHERE id=?').run(label, number, active, id);
    await saveAssignees(id, req.body && req.body.user_ids);
    res.json({ message: 'Virtual number updated', id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /settings/virtual-numbers/:id — remove a virtual number + its assignments.
router.delete('/virtual-numbers/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    await ensureVirtualNumberTables();
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    await db.prepare('DELETE FROM call_number_users WHERE virtual_number_id=?').run(id);
    await db.prepare('DELETE FROM call_virtual_numbers WHERE id=?').run(id);
    res.json({ message: 'Removed', id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Test connection endpoints
// Email: verifies the very transporter real sends use. This used to build its own from the
// app_settings copy, so it could pass while every actual send failed on a dead password.
router.post('/integrations/test/email', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const r = await verifyEmail();
    res.json({ success: true, message: `Email connection successful: signed in as ${r.user} on ${r.host}:${r.port}` });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

router.post('/integrations/test/whatsapp', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const rows = await db.prepare("SELECT key,value FROM app_settings WHERE key LIKE 'WATI_%'").all();
    const cfg = {}; rows.forEach(r => { cfg[r.key] = r.value; });
    const url = cfg.WATI_API_URL || process.env.WATI_API_URL;
    const token = cfg.WATI_API_TOKEN || process.env.WATI_API_TOKEN;
    if (!url || !token) return res.status(400).json({ success: false, error: 'WATI not configured' });
    const response = await fetch(url + '/api/v1/getContacts?pageSize=1', { headers: { Authorization: token } });
    if (response.ok) res.json({ success: true, message: 'WhatsApp (WATI) connection successful' });
    else res.status(400).json({ success: false, error: 'WATI returned ' + response.status });
  } catch (e) { res.status(400).json({ success: false, error: e.message }); }
});

// ── GENERIC APP_SETTINGS ──────────────────────────────────────────
// app_settings holds integration credentials (Razorpay, WATI, Exotel, Google, ticket API
// key) in plain text. This read was public and returned any key verbatim, so every one of
// those was readable without logging in. Nothing in the app calls it; it is now admin-only
// and will not return a secret at all, because the integrations endpoint masks them and
// this must not be a way round that.
const SECRET_KEY = /(PASS|SECRET|TOKEN|API_KEY)/i;

router.get('/key/:key', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    if (SECRET_KEY.test(req.params.key) || isEmailKey(req.params.key)) {
      return res.status(403).json({ error: 'This setting cannot be read through this endpoint' });
    }
    const row = await db.prepare('SELECT value FROM app_settings WHERE key=?').get(req.params.key);
    res.json({ key: req.params.key, value: row ? row.value : null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/key/:key', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    if (isEmailKey(req.params.key)) return res.status(400).json({ error: EMAIL_ENV_ONLY });
    const { value } = req.body;
    await db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')").run(req.params.key, value);
    res.json({ message: 'Saved' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.get('/integrations', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const integrationKeys = ['EMAIL_HOST','EMAIL_PORT','EMAIL_USER','EMAIL_FROM_NAME','WATI_API_URL','WATI_API_TOKEN','SMS_PROVIDER','SMS_API_KEY','SMS_SENDER_ID','GOOGLE_CALENDAR_CLIENT_ID','GOOGLE_CALENDAR_ID','RAZORPAY_KEY_ID','MOODLE_URL','EXOTEL_SID','EXOTEL_API_KEY','EXOTEL_CALLER_ID','EXOTEL_SUBDOMAIN'];
    const rows = await db.prepare('SELECT key,value FROM app_settings WHERE key IN (' + integrationKeys.map(()=>'?').join(',') + ')').all(...integrationKeys);
    const cfg = {}; rows.forEach(r => { cfg[r.key] = r.value; });
    res.json(cfg);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/integrations', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const stmt = db.prepare("INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')");
    // Email keys are env-only (see EMAIL_KEYS); writing them here would recreate the copy.
    for (const [k, v] of Object.entries(req.body)) { if (!isEmailKey(k)) await stmt.run(k, v||''); }
    res.json({ message: 'Integration settings saved' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// DELETE /courses/:id
router.delete('/courses/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const active = await db.prepare("SELECT COUNT(*) as cnt FROM batches WHERE course_id=? AND status='active'").get(req.params.id);
    if (active.cnt > 0) return res.status(409).json({ error: 'Cannot delete: course has active batches' });
    await db.prepare('DELETE FROM courses WHERE id=?').run(req.params.id);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// DELETE /centers/:id
router.delete('/centers/:id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const id = req.params.id;
    const active = await db.prepare("SELECT COUNT(*) as cnt FROM batches WHERE center_id=? AND status='active'").get(id);
    if (active.cnt > 0) return res.status(409).json({ error: 'Cannot delete: centre has active batches. Complete or cancel them first.' });
    const inv = await db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE center_id=?").get(id);
    if (inv.cnt > 0) return res.status(409).json({ error: `Cannot delete: this centre has ${inv.cnt} invoice(s) linked to it. Invoices are financial records and must be reassigned or removed before the centre can be deleted.` });
    await db.prepare('UPDATE batches SET center_id=NULL WHERE center_id=?').run(id);
    await db.prepare('UPDATE trainers SET center_id=NULL WHERE center_id=?').run(id);
    await db.prepare('UPDATE students SET center_id=NULL WHERE center_id=?').run(id);
    await db.prepare('DELETE FROM center_courses WHERE center_id=?').run(id);
    await db.prepare('DELETE FROM centers WHERE id=?').run(id);
    res.json({ success: true });
  } catch(e) {
    // Postgres foreign-key violation — surface a readable message instead of raw SQL.
    if (e.code === '23503') return res.status(409).json({ error: 'Cannot delete: this centre is still linked to other records (such as invoices or admissions). Please reassign or remove those first.' });
    res.status(500).json({ error: e.message });
  }
});

// CENTER-COURSE MAPPINGS
router.get('/center-courses', async (req, res) => {
  try {
    const { course_id } = req.query;
    let rows;
    if (course_id) {
      rows = await db.prepare('SELECT cc.*, c.name as center_name FROM center_courses cc JOIN centers c ON c.id=cc.center_id WHERE cc.course_id=?').all(course_id);
    } else {
      rows = await db.prepare('SELECT cc.*, c.name as center_name, co.name as course_name FROM center_courses cc JOIN centers c ON c.id=cc.center_id JOIN courses co ON co.id=cc.course_id').all();
    }
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.post('/center-courses', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { center_id, course_id } = req.body;
    if (!center_id || !course_id) return res.status(400).json({ error: 'center_id and course_id required' });
    await db.prepare('INSERT OR IGNORE INTO center_courses (center_id, course_id) VALUES (?,?)').run(center_id, course_id);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.delete('/center-courses', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { center_id, course_id } = req.body;
    if (!center_id || !course_id) return res.status(400).json({ error: 'center_id and course_id required' });
    await db.prepare('DELETE FROM center_courses WHERE center_id=? AND course_id=?').run(center_id, course_id);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

router.put('/center-courses/course/:course_id', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { center_ids } = req.body;
    const course_id = req.params.course_id;
    await db.prepare('DELETE FROM center_courses WHERE course_id=?').run(course_id);
    if (Array.isArray(center_ids) && center_ids.length) {
      const ins = db.prepare('INSERT OR IGNORE INTO center_courses (center_id, course_id) VALUES (?,?)');
      for (const cid of center_ids) await ins.run(cid, course_id);
    }
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// ── ROLE PERMISSIONS (Settings → User Roles) ─────────────────────────────────
const { loadMatrix, invalidateCache, PERMS, ROLES, MODULES, OPS, loadRoles } = require('../middleware/perm');

// GET /settings/role-permissions — the full matrix + catalogue
// Now also returns the module/op catalogue, custom roles, and per-role settings
// so the Settings screen can render the grouped grid, scope + financial controls.
router.get('/role-permissions', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    invalidateCache(); // always fresh for the settings screen
    const matrix = await loadMatrix();
    const roles = await loadRoles();
    let customRoles = [];
    try { customRoles = await db.prepare('SELECT id, key, label, created_at FROM custom_roles ORDER BY id').all(); } catch (e) {}
    let settingsRows = [];
    try { settingsRows = await db.prepare('SELECT * FROM role_settings').all(); } catch (e) {}
    const roleSettings = {};
    for (const r of settingsRows) roleSettings[r.role] = r;
    res.json({ perms: PERMS, roles, matrix, modules: MODULES, ops: OPS, customRoles, roleSettings });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /settings/role-permissions — save one cell: { role, perm, allowed }
router.put('/role-permissions', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { role, perm, allowed } = req.body;
    const roles = await loadRoles();
    if (!roles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
    if (!PERMS.some(p => p.key === perm)) return res.status(400).json({ error: 'Invalid permission' });
    if (role === 'admin') return res.status(400).json({ error: 'Admin permissions cannot be changed' });
    await db.prepare(`INSERT INTO role_permissions (role, perm, allowed) VALUES (?,?,?)
      ON CONFLICT(role, perm) DO UPDATE SET allowed=excluded.allowed`).run(role, perm, allowed ? 1 : 0);
    invalidateCache();
    res.json({ message: 'Permission updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── CUSTOM ROLES (Settings → User Roles) ─────────────────────────────────────
// Admin-defined roles. Additive: they extend the role list; built-in roles are
// never touched. A new role starts with NO permissions (admin grants them in the
// matrix) and no scope/financial overrides (falls back to safe defaults).
router.post('/custom-roles', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const label = (req.body.label || '').trim();
    if (!label) return res.status(400).json({ error: 'Role name is required' });
    // Derive a safe key: lowercase, alphanumerics → underscores.
    let key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!key) return res.status(400).json({ error: 'Role name must contain letters or numbers' });
    const existing = await loadRoles();
    if (existing.includes(key)) return res.status(400).json({ error: 'A role with that name already exists' });
    await db.prepare('INSERT INTO custom_roles (key, label) VALUES (?,?)').run(key, label);
    invalidateCache();
    res.json({ message: 'Role created', key, label });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/custom-roles/:key', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const key = req.params.key;
    if (ROLES.includes(key)) return res.status(400).json({ error: 'Built-in roles cannot be deleted' });
    const row = await db.prepare('SELECT id FROM custom_roles WHERE key=?').get(key);
    if (!row) return res.status(404).json({ error: 'Role not found' });
    // Refuse if any user is still assigned this role (avoid orphaning accounts).
    const inUse = await db.prepare('SELECT COUNT(*)::int AS n FROM users WHERE role=?').get(key);
    if (inUse && inUse.n > 0) return res.status(400).json({ error: 'Cannot delete: ' + inUse.n + ' user(s) still have this role' });
    await db.prepare('DELETE FROM custom_roles WHERE key=?').run(key);
    await db.prepare('DELETE FROM role_permissions WHERE role=?').run(key);
    await db.prepare('DELETE FROM role_settings WHERE role=?').run(key);
    invalidateCache();
    res.json({ message: 'Role deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ROLE SETTINGS: scope + financial controls + maker-checker ────────────────
// PUT /settings/role-settings — upsert one role's behavioural settings.
// Any field omitted from the body is left unchanged. All fields are optional and
// null/0 means "current behaviour" so nothing changes until explicitly set.
router.put('/role-settings', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const { role } = req.body;
    const roles = await loadRoles();
    if (!roles.includes(role)) return res.status(400).json({ error: 'Invalid role' });
    if (role === 'admin') return res.status(400).json({ error: 'Admin settings cannot be restricted' });

    const existing = await db.prepare('SELECT * FROM role_settings WHERE role=?').get(role) || {};
    const pick = (field, transform) => {
      if (!(field in req.body)) return existing[field] !== undefined ? existing[field] : null;
      const v = req.body[field];
      if (v === '' || v === null || v === undefined) return null;
      return transform ? transform(v) : v;
    };
    const scope = ('data_scope' in req.body)
      ? (['all', 'center', 'batch'].includes(req.body.data_scope) ? req.body.data_scope : null)
      : (existing.data_scope !== undefined ? existing.data_scope : null);
    const discount_ceiling = pick('discount_ceiling', Number);
    const refund_limit     = pick('refund_limit', Number);
    const flag = (f) => ('require_approval_' + f) in req.body
      ? (req.body['require_approval_' + f] ? 1 : 0)
      : (existing['require_approval_' + f] || 0);

    await db.prepare(`INSERT INTO role_settings
      (role, data_scope, discount_ceiling, refund_limit, require_approval_delete, require_approval_refund, require_approval_discount, updated_at)
      VALUES (?,?,?,?,?,?,?, to_char(now(),'YYYY-MM-DD HH24:MI:SS'))
      ON CONFLICT(role) DO UPDATE SET
        data_scope=excluded.data_scope,
        discount_ceiling=excluded.discount_ceiling,
        refund_limit=excluded.refund_limit,
        require_approval_delete=excluded.require_approval_delete,
        require_approval_refund=excluded.require_approval_refund,
        require_approval_discount=excluded.require_approval_discount,
        updated_at=excluded.updated_at`)
      .run(role, scope, discount_ceiling, refund_limit, flag('delete'), flag('refund'), flag('discount'));
    invalidateCache();
    res.json({ message: 'Role settings updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ESCALATION SLA (Settings → User Roles → Escalation) ──────────────────────
// Configurable escalation time windows (in HOURS) per priority: Hot / Warm / Cold.
// There is one COMMON default (scope_key '__common__') plus optional per-role
// overrides. A role that leaves a priority blank inherits the common value.
const COMMON_KEY = '__common__';
const PRIORITIES = [
  { key: 'hot',  label: 'Hot',  col: 'sla_hot_hours' },
  { key: 'warm', label: 'Warm', col: 'sla_warm_hours' },
  { key: 'cold', label: 'Cold', col: 'sla_cold_hours' }
];

// GET /settings/escalation — common defaults + every role's override + catalogue.
router.get('/escalation', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const roles = await loadRoles();
    let rows = [];
    try { rows = await db.prepare('SELECT * FROM escalation_settings').all(); } catch (e) {}
    const byKey = {};
    for (const r of rows) byKey[r.scope_key] = r;
    res.json({
      priorities: PRIORITIES,
      roles,
      common: byKey[COMMON_KEY] || {},
      roleSettings: roles.reduce((acc, r) => { if (byKey[r]) acc[r] = byKey[r]; return acc; }, {})
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /settings/escalation — upsert one scope (a role, or '__common__').
// Body: { scope_key, sla_hot_hours, sla_warm_hours, sla_cold_hours }.
// Any field omitted is left unchanged; '' / null clears it (→ inherits common).
router.put('/escalation', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const scope = req.body.scope_key;
    const roles = await loadRoles();
    if (scope !== COMMON_KEY && !roles.includes(scope)) return res.status(400).json({ error: 'Invalid scope' });
    const existing = await db.prepare('SELECT * FROM escalation_settings WHERE scope_key=?').get(scope) || {};
    const num = (field) => {
      if (!(field in req.body)) return existing[field] !== undefined ? existing[field] : null;
      const v = req.body[field];
      if (v === '' || v === null || v === undefined) return null;
      const n = Number(v);
      return (isNaN(n) || n < 0) ? null : n;
    };
    await db.prepare(`INSERT INTO escalation_settings
      (scope_key, sla_hot_hours, sla_warm_hours, sla_cold_hours, updated_at)
      VALUES (?,?,?,?, to_char(now(),'YYYY-MM-DD HH24:MI:SS'))
      ON CONFLICT(scope_key) DO UPDATE SET
        sla_hot_hours=excluded.sla_hot_hours,
        sla_warm_hours=excluded.sla_warm_hours,
        sla_cold_hours=excluded.sla_cold_hours,
        updated_at=excluded.updated_at`)
      .run(scope, num('sla_hot_hours'), num('sla_warm_hours'), num('sla_cold_hours'));
    res.json({ message: 'Escalation settings updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Effective SLA hours for a (role, priority): the role's own value if set, else
// the common default, else null. Exported for a future ticket engine to consume.
async function effectiveSlaHours(role, priority) {
  const p = PRIORITIES.find(x => x.key === (priority || '').toLowerCase());
  if (!p) return null;
  try {
    const roleRow = await db.prepare('SELECT * FROM escalation_settings WHERE scope_key=?').get(role);
    if (roleRow && roleRow[p.col] != null) return Number(roleRow[p.col]);
    const common = await db.prepare('SELECT * FROM escalation_settings WHERE scope_key=?').get(COMMON_KEY);
    if (common && common[p.col] != null) return Number(common[p.col]);
  } catch (e) {}
  return null;
}

// ── Escalation ladders (Settings → Escalation Matrix) ────────────────────────
// CEO-configurable ticket escalation chains. GET returns the merged ladders (DB
// overrides on top of the built-in defaults) plus the defaults and the role
// list; PUT upserts one raiser role's ladder; DELETE reverts one to default.
const ladderMw = require('../middleware/ticket-ladder');
const { nowIST } = require('../lib/ist');

router.get('/escalation-ladders', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const roles = await loadRoles();
    const ladders = await ladderMw.getLadders();
    res.json({ roles, ladders, defaults: ladderMw.defaultLadders() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /settings/escalation-ladders  { raiser_role, rungs: [roleKey, ...] }
router.put('/escalation-ladders', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    const roles = await loadRoles();
    const raiser = req.body.raiser_role;
    const rungs = Array.isArray(req.body.rungs) ? req.body.rungs : null;
    if (!raiser || !roles.includes(raiser)) return res.status(400).json({ error: 'Invalid raiser role' });
    if (!rungs || !rungs.length) return res.status(400).json({ error: 'A ladder needs at least one rung' });
    for (const r of rungs) {
      if (!roles.includes(r)) return res.status(400).json({ error: 'Unknown role in ladder: ' + r });
    }
    if (new Set(rungs).size !== rungs.length) return res.status(400).json({ error: 'A role cannot appear twice in the same ladder' });
    await ladderMw.setLadder(raiser, rungs);
    res.json({ message: 'Escalation ladder updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /settings/escalation-ladders/:role — revert to the built-in default.
router.delete('/escalation-ladders/:role', [authenticate, requireRole('admin')], async (req, res) => {
  try {
    await ladderMw.resetLadder(req.params.role);
    res.json({ message: 'Escalation ladder reset to default' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports.effectiveSlaHours = effectiveSlaHours;

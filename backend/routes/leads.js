const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { checkFieldEdits } = require('../middleware/perm');
const { centerScopeIds } = require('../middleware/center-scope');
const notify = require('../notifications');
const router = express.Router();
router.use(authenticate);

// ── helpers ──────────────────────────────────────────────────────────────────
async function logActivity(lead_id, type, note, user_id) {
  try { await db.prepare('INSERT INTO lead_activities (lead_id,type,note,created_by) VALUES (?,?,?,?)').run(lead_id, type, note, user_id); } catch(e) {}
}
// Lead visibility (management rules, 2026-08-20):
//   CEO (admin) and HO Manager ('coordinator')      → every lead
//   Center Manager ('center_manager')                → all leads of their center(s), plus their own assigned
//   Coordinator ('regional_manager')                  → FORM leads of their center(s), plus their own assigned
//   everyone else (Telecaller 'counselor', etc.)      → only leads assigned to them (unchanged)
//
// A lead "belongs to a center" when its OWNER (assigned_to) is a user of that
// center (users.center_id or a user_centers row), OR its training_centre text
// names that center. Owner-derivation carries almost all of it: at the time of
// writing 226 of 253 live leads (incl. ALL form leads) have NULL training_centre.
// A "form lead" is one with a form_responses row pointing at it.
// Center membership comes from centerScopeIds(), which also honours the
// Settings → User Roles data-scope override ('all' relaxes the center filter).
// This scope covers READS only — edits stay on edit/update_leads field perms,
// and Change Owner / delete stay admin-only.
function isAdmin(req) { return !!(req.user && req.user.role === 'admin'); }
function seesAllLeads(req) { return !!(req.user && (req.user.role === 'admin' || req.user.role === 'coordinator')); }
function ownsLead(req, lead) { return isAdmin(req) || (lead && String(lead.assigned_to) === String(req.user.id)); }

// Build the WHERE fragment implementing the table above for the current user.
// Returns null for unrestricted, else { sql, params }. `alias` prefixes lead
// columns (e.g. 'l'); center id lists are validated integers so inlining is safe.
async function leadScopeSQL(req, alias) {
  const a = alias ? alias + '.' : '';
  const role = req.user && req.user.role;
  if (seesAllLeads(req)) return null;
  if (role === 'center_manager' || role === 'regional_manager') {
    const isFormLead = `EXISTS (SELECT 1 FROM form_responses fr WHERE fr.lead_id=${a}id)`;
    const ids = ((await centerScopeIds(req.user)) || []).map(Number).filter(Number.isInteger);
    if (!ids.length) {
      // No center assigned, or scope override 'all': no center restriction
      // (matches the convention in middleware/center-scope.js). The Coordinator
      // role is still limited to form leads + own.
      return role === 'center_manager'
        ? null
        : { sql: `(${isFormLead} OR ${a}assigned_to=?)`, params: [req.user.id] };
    }
    const inIds = ids.join(',');
    const centerLead = `(${a}assigned_to IN (SELECT id FROM users WHERE center_id IN (${inIds}) UNION SELECT user_id FROM user_centers WHERE center_id IN (${inIds}))`
      + ` OR ${a}training_centre IN (SELECT name FROM centers WHERE id IN (${inIds})))`;
    return role === 'center_manager'
      ? { sql: `(${centerLead} OR ${a}assigned_to=?)`, params: [req.user.id] }
      : { sql: `((${isFormLead} AND ${centerLead}) OR ${a}assigned_to=?)`, params: [req.user.id] };
  }
  return { sql: `${a}assigned_to=?`, params: [req.user.id] };
}

// Single-lead variant for the GET /:id detail routes: may THIS user see THIS lead?
async function canSeeLead(req, leadId) {
  const scope = await leadScopeSQL(req, 'l');
  if (!scope) return true;
  const row = await db.prepare(`SELECT 1 AS ok FROM leads l WHERE l.id=? AND ${scope.sql}`).get(leadId, ...scope.params);
  return !!row;
}

// ── multer + xlsx (optional — graceful degradation if not installed) ──────────
let multer, XLSX;
try { multer = require('multer'); XLSX = require('xlsx'); } catch(e) {}
const upload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 5*1024*1024 } }) : null;

// ── Custom fields (admin-defined extra fields on leads) ───────────────────────
const path = require('path');
const fs = require('fs');
const { todayIST, daysBetweenIST } = require('../lib/ist');
const { LEAD_STAGES, OPEN_STAGES, CLOSED_STAGES_SQL, isClosedStage, normalizeStage } = require('../lib/lead-stages');

// next_contact / last_contact are business dates stored as TEXT, normally 'YYYY-MM-DD'
// straight from an <input type="date">. Older rows may carry a time or another format,
// so read defensively; null means "no usable date".
function leadDay(v) {
  const s = String(v == null ? '' : v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d) ? null : todayIST(d);
}

// Validates a next follow-up date coming from a form. Returns an error message or null.
function nextContactError(v, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return 'Next follow-up must be a date (YYYY-MM-DD).';
  if (v < today) return 'Next follow-up date cannot be in the past.';
  return null;
}
const CF_DIR = path.join(__dirname, '..', 'uploads', 'public', 'lead-fields');
try { fs.mkdirSync(CF_DIR, { recursive: true }); } catch(e) {}
const cfUpload = multer ? multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, CF_DIR),
    filename: (req, file, cb) => {
      const safe = String(file.originalname || 'file').replace(/[^A-Za-z0-9._-]/g, '_').slice(-60);
      cb(null, Date.now() + '-' + Math.round(Math.random()*1e6) + '-' + safe);
    }
  }),
  limits: { fileSize: 15*1024*1024 }
}) : null;

const CF_TYPES = ['text','textarea','number','date','dropdown','checkbox','file'];
function slugify(s) {
  return String(s||'').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'field';
}
function parseOptions(v) {
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) {
    try { const j = JSON.parse(v); if (Array.isArray(j)) return j.map(x => String(x).trim()).filter(Boolean); } catch(e) {}
    return v.split(/[\n,]/).map(x => x.trim()).filter(Boolean);
  }
  return [];
}
function shapeField(row) {
  return {
    id: row.id, field_key: row.field_key, label: row.label, type: row.type,
    options: parseOptions(row.options), required: !!row.required,
    placeholder: row.placeholder || '', default_value: row.default_value || '',
    sort_order: row.sort_order || 0, active: row.active !== false
  };
}

// List active custom fields — any authenticated user (needed to render forms).
router.get('/custom-fields', async (req, res) => {
  try {
    const rows = await db.prepare('SELECT * FROM lead_custom_fields WHERE active IS NOT FALSE ORDER BY sort_order ASC, id ASC').all();
    res.json(rows.map(shapeField));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Create a custom field (admin only).
router.post('/custom-fields', requireRole('admin'), async (req, res) => {
  try {
    const { label, type, options, required, placeholder, default_value } = req.body;
    if (!label || !String(label).trim()) return res.status(400).json({ error: 'Field title is required' });
    const t = CF_TYPES.includes(type) ? type : 'text';
    const opts = parseOptions(options);
    if (t === 'dropdown' && opts.length === 0) return res.status(400).json({ error: 'Dropdown fields need at least one option' });
    // Unique key from the label.
    let base = slugify(label), key = base, n = 1;
    while (await db.prepare('SELECT id FROM lead_custom_fields WHERE field_key=?').get(key)) key = base + '_' + (++n);
    const maxo = (await db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 as n FROM lead_custom_fields').get()).n;
    const r = await db.prepare('INSERT INTO lead_custom_fields (field_key,label,type,options,required,placeholder,default_value,sort_order,active) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(key, String(label).trim(), t, JSON.stringify(opts), !!required, placeholder||null, default_value||null, maxo, true);
    res.status(201).json({ id: r.lastInsertRowid, field_key: key, message: 'Custom field created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Update a custom field (admin only).
router.put('/custom-fields/:id', requireRole('admin'), async (req, res) => {
  try {
    const { label, type, options, required, placeholder, default_value, sort_order, active } = req.body;
    const t = (type && CF_TYPES.includes(type)) ? type : null;
    const opts = (options !== undefined) ? JSON.stringify(parseOptions(options)) : null;
    await db.prepare(`UPDATE lead_custom_fields SET
      label=COALESCE(?,label), type=COALESCE(?,type), options=COALESCE(?,options),
      required=COALESCE(?,required), placeholder=COALESCE(?,placeholder), default_value=COALESCE(?,default_value),
      sort_order=COALESCE(?,sort_order), active=COALESCE(?,active) WHERE id=?`)
      .run(label ? String(label).trim() : null, t, opts,
        (required === undefined ? null : !!required), (placeholder === undefined ? null : (placeholder||'')),
        (default_value === undefined ? null : (default_value||'')),
        (sort_order === undefined ? null : sort_order), (active === undefined ? null : !!active), req.params.id);
    res.json({ message: 'Custom field updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete a custom field (admin only). Existing lead values are left untouched.
router.delete('/custom-fields/:id', requireRole('admin'), async (req, res) => {
  try {
    await db.prepare('DELETE FROM lead_custom_fields WHERE id=?').run(req.params.id);
    res.json({ message: 'Custom field deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Upload a file for a file-type custom field. Returns a public URL.
router.post('/custom-fields/upload',
  cfUpload ? cfUpload.single('file') : (req, res) => res.status(503).json({ error: 'File upload unavailable' }),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    res.json({ url: '/uploads/lead-fields/' + req.file.filename, name: req.file.originalname });
  }
);

// ── GET /leads ────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const { stage } = req.query;
    let q = `SELECT l.*, u.name as assigned_name FROM leads l LEFT JOIN users u ON l.assigned_to=u.id WHERE 1=1`;
    const params = [];
    const scope = await leadScopeSQL(req, 'l');
    if (scope) { q += ' AND ' + scope.sql; params.push(...scope.params); }
    if (stage) { q += ' AND l.stage=?'; params.push(stage); }
    q += ' ORDER BY l.created_at DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/pipeline ───────────────────────────────────────────────────────
router.get('/pipeline', async (req, res) => {
  try {
    const result = {};
    // Same visibility as the list, so the KPI counts match what the user sees.
    const scope = await leadScopeSQL(req, 'leads');
    for (const s of LEAD_STAGES) {
      const p = scope ? [s, ...scope.params] : [s];
      result[s] = Number((await db.prepare('SELECT COUNT(*) as c FROM leads WHERE stage=?' + (scope ? ' AND ' + scope.sql : '')).get(...p)).c) || 0;
    }
    result.total = LEAD_STAGES.reduce((a, s) => a + (result[s] || 0), 0);
    // Open leads only — Converted and Not Interested are finished, not "in pipeline".
    result.active = OPEN_STAGES.reduce((a, s) => a + (result[s] || 0), 0);
    result.conversion_rate = result.total > 0 ? Math.round((result['converted']/result.total)*100) : 0;
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /leads/mass-transfer — reassign selected leads to a new counsellor.
// NOTE: the "Mass Transfer" screen was removed, but this endpoint is still live —
// it backs the "Change Owner" bulk action on the Leads list (submitChangeOwner()
// in the frontend). Do not delete it with the mass-transfer UI.
router.post('/mass-transfer', requireRole('admin'), async (req, res) => {
  try {
    const { to_user_id, ids } = req.body || {};
    if (!to_user_id) return res.status(400).json({ error: 'Select a counsellor to transfer to.' });
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'No leads selected.' });
    const cleanIds = [...new Set(ids.map(x => Number(x)).filter(x => Number.isInteger(x) && x > 0))];
    if (!cleanIds.length) return res.status(400).json({ error: 'No valid leads selected.' });
    const target = await db.prepare('SELECT id, name FROM users WHERE id=?').get(Number(to_user_id));
    if (!target) return res.status(400).json({ error: 'Target counsellor not found.' });
    // cleanIds are validated positive integers, so inlining them is injection-safe.
    await db.prepare('UPDATE leads SET assigned_to=? WHERE id IN (' + cleanIds.join(',') + ')').run(Number(to_user_id));
    for (const id of cleanIds) {
      logActivity(id, 'transfer', 'Lead transferred to ' + target.name + ' (mass transfer)', req.user.id);
    }
    res.json({ transferred: cleanIds.length, to: target.name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bulk actions on selected leads (Mass Update / Mass Convert) ──────────────
// Whitelisted fields the bulk-update endpoint is allowed to set. Any other
// field name in the request is ignored (guards against arbitrary column writes).
const BULK_UPDATE_FIELDS = {
  stage:           { col: 'stage',           label: 'Lead Stage' },
  source:          { col: 'source',          label: 'Source' },
  course_interest: { col: 'course_interest', label: 'Course' },
  next_contact:    { col: 'next_contact',    label: 'Next Follow-up' },
};

// Sanitise an incoming id list into unique positive integers.
function cleanLeadIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map(x => Number(x)).filter(x => Number.isInteger(x) && x > 0))];
}

// POST /leads/bulk-update — set ONE field on many leads at once.
// Body: { field, value, ids }.  Used by both "Mass Update" and "Mass Convert"
// (which simply sends field='stage', value='converted').
router.post('/bulk-update', async (req, res) => {
  try {
    const { field, value, ids } = req.body || {};
    const def = BULK_UPDATE_FIELDS[field];
    if (!def) return res.status(400).json({ error: 'That field cannot be bulk-updated.' });
    if (value === undefined || value === null || String(value).trim() === '')
      return res.status(400).json({ error: 'Please provide a value to set.' });
    const cleanIds = cleanLeadIds(ids);
    if (!cleanIds.length) return res.status(400).json({ error: 'No leads selected.' });

    // Non-admins may only touch leads they own.
    let scoped = cleanIds;
    if (!isAdmin(req)) {
      const owned = await db.prepare('SELECT id FROM leads WHERE assigned_to=? AND id IN (' + cleanIds.join(',') + ')').all(req.user.id);
      scoped = owned.map(r => Number(r.id));
    }
    if (!scoped.length) return res.status(403).json({ error: 'You can only update leads assigned to you.' });

    // Read previous stage values first so we can log accurate stage-change notes.
    const prevRows = def.col === 'stage'
      ? await db.prepare('SELECT id, stage FROM leads WHERE id IN (' + scoped.join(',') + ')').all()
      : [];
    const prevStage = {}; for (const r of prevRows) prevStage[r.id] = r.stage;

    let val = String(value);
    if (def.col === 'stage') {
      val = normalizeStage(value);
      if (!val) return res.status(400).json({ error: 'Unknown lead stage "' + value + '".' });
    }
    // Closing a lead ends its follow-up schedule. last_contact is NOT touched: editing a
    // record is not contacting the person, and Follow-up Due reads it as exactly that.
    const clearNext = def.col === 'stage' && isClosedStage(val) ? ', next_contact=NULL' : '';
    // def.col is from the whitelist and scoped ids are validated integers → safe to inline.
    await db.prepare('UPDATE leads SET "' + def.col + '"=?' + clearNext + ' WHERE id IN (' + scoped.join(',') + ')').run(val);

    for (const id of scoped) {
      if (def.col === 'stage') {
        if (prevStage[id] !== val) await logActivity(id, 'stage_change', 'Stage changed: ' + prevStage[id] + ' → ' + val + ' (bulk)', req.user.id);
      } else {
        await logActivity(id, 'update', def.label + ' set to "' + val + '" (bulk)', req.user.id);
      }
    }
    res.json({ updated: scoped.length, skipped: cleanIds.length - scoped.length, field: def.label });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /leads/bulk-email — send one templated email per selected lead.
// Body: { template_id, ids }.  Enforces a per-day send cap (EMAIL_DAILY_CAP,
// default 300) counted from email_tracking so a mass send can't blow the quota.
router.post('/bulk-email', async (req, res) => {
  try {
    const { template_id, ids } = req.body || {};
    const cleanIds = cleanLeadIds(ids);
    if (!cleanIds.length) return res.status(400).json({ error: 'No leads selected.' });
    const tpl = await db.prepare('SELECT * FROM email_templates WHERE id=?').get(Number(template_id));
    if (!tpl) return res.status(400).json({ error: 'Pick an email template to send.' });

    // Scope to owned leads for non-admins.
    let where = 'id IN (' + cleanIds.join(',') + ')';
    const params = [];
    if (!isAdmin(req)) { where += ' AND assigned_to=?'; params.push(req.user.id); }
    const leads = await db.prepare('SELECT * FROM leads WHERE ' + where).all(...params);

    // Daily cap check.
    const cap = Math.max(parseInt(process.env.EMAIL_DAILY_CAP, 10) || 300, 1);
    const sentToday = Number((await db.prepare("SELECT COUNT(*) AS c FROM email_tracking WHERE substr(sent_at,1,10)=to_char(CURRENT_DATE,'YYYY-MM-DD')").get()).c) || 0;
    const remaining = cap - sentToday;
    if (remaining <= 0) return res.status(429).json({ error: 'Daily email limit reached (' + cap + '/day). Try again tomorrow.' });

    const crypto = require('crypto');
    const base = (process.env.PUBLIC_BASE_URL || req.headers.origin || (req.protocol + '://' + req.get('host'))).replace(/\/$/, '');
    let sent = 0, failed = 0, noEmail = 0, capped = 0;
    for (const l of leads) {
      if (sent >= remaining) { capped++; continue; }
      if (!l.email) { noEmail++; continue; }
      const trackUuid = crypto.randomUUID();
      let html = `<p>Dear ${l.name},</p>${tpl.body || ''}<br><p>— Rooman Technologies</p>`;
      html = html.replace(/href="(https?:\/\/[^"]+)"/g, (m, u) =>
        'href="' + base + '/api/track/email/click/' + trackUuid + '?u=' + encodeURIComponent(u) + '"');
      html += `<img src="${base}/api/track/email/open/${trackUuid}" width="1" height="1" style="display:none" alt="">`;
      const bodyText = String(tpl.body || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3000);
      try {
        await db.prepare("INSERT INTO email_tracking (uuid, lead_id, subject, body, sent_at) VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))").run(trackUuid, l.id, tpl.subject, bodyText);
      } catch (e) { /* tracking best-effort */ }
      const result = await notify.sendEmail(l.email, tpl.subject, html);
      if (result.skipped) return res.status(400).json({ error: 'Email is not configured (missing SMTP credentials).' });
      if (result.error) { failed++; continue; }
      await logActivity(l.id, 'email', 'Email: ' + tpl.subject + ' (mass email)', req.user.id);
      await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
      sent++;
    }
    res.json({ sent, failed, noEmail, capped, remaining: Math.max(remaining - sent, 0), cap });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/overdue-followup  (MUST be before /:id) ───────────────────────
// The Follow-up Due list: every OPEN lead that has a next follow-up date. A lead with no
// date is "Unscheduled" and stays on the All Leads tab; entering a date is what moves it
// here. Closed stages (Converted, Not Interested) never appear, whatever their dates say.
//
// Each row gains, all in Indian calendar days:
//   followup_date       next_contact as 'YYYY-MM-DD'
//   followup_status     'overdue' | 'today' | 'upcoming'
//   days_overdue        days past the follow-up date (0 unless overdue)
//   days_until          days until the follow-up date (0 unless upcoming)
//   days_since_contact  days since last_contact, or null if never recorded
// Sorted most overdue first, then due today, then soonest upcoming; ties go to the
// hotter stage. Still a plain array, so older callers keep working.
router.get('/overdue-followup', async (req, res) => {
  try {
    const params = [];
    let q = `SELECT l.*, u.name as assigned_name FROM leads l LEFT JOIN users u ON l.assigned_to=u.id
      WHERE l.stage NOT IN (${CLOSED_STAGES_SQL}) AND l.next_contact IS NOT NULL AND TRIM(l.next_contact) <> ''`;
    const scope = await leadScopeSQL(req, 'l');
    if (scope) { q += ' AND ' + scope.sql; params.push(...scope.params); }
    const rows = await db.prepare(q).all(...params);

    const today = todayIST();
    const STAGE_RANK = { 'hot-lead': 0, 'lead': 1, 'enquiry': 2 };
    const STATUS_RANK = { overdue: 0, today: 1, upcoming: 2 };
    const out = [];
    for (const l of rows) {
      const due = leadDay(l.next_contact);
      if (!due) continue; // unreadable date: nothing to schedule against
      const diff = daysBetweenIST(due, today); // > 0 overdue, 0 today, < 0 upcoming
      const last = leadDay(l.last_contact);
      out.push({
        ...l,
        followup_date: due,
        followup_status: diff > 0 ? 'overdue' : diff === 0 ? 'today' : 'upcoming',
        days_overdue: Math.max(diff, 0),
        days_until: Math.max(-diff, 0),
        days_since_contact: last ? Math.max(daysBetweenIST(last, today), 0) : null,
      });
    }
    out.sort((a, b) =>
      (STATUS_RANK[a.followup_status] - STATUS_RANK[b.followup_status])
      || (b.days_overdue - a.days_overdue)
      || (a.days_until - b.days_until)
      || ((STAGE_RANK[a.stage] ?? 9) - (STAGE_RANK[b.stage] ?? 9))
      || String(a.name || '').localeCompare(String(b.name || '')));
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/wati-templates — Meta-APPROVED WhatsApp templates (MUST be before /:id)
router.get('/wati-templates', async (req, res) => {
  try {
    if (!process.env.WATI_API_URL || !process.env.WATI_API_TOKEN) return res.status(400).json({ error: 'WhatsApp (WATI) is not configured' });
    res.json(await notify.listWatiApprovedTemplates());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id ────────────────────────────────────────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const l = await db.prepare(`SELECT l.*, u.name as assigned_name FROM leads l LEFT JOIN users u ON l.assigned_to=u.id WHERE l.id=?`).get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    if (!ownsLead(req, l) && !(await canSeeLead(req, l.id))) return res.status(403).json({ error: 'This lead is outside your scope' });
    res.json(l);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/activities ─────────────────────────────────────────────────
router.get('/:id/activities', async (req, res) => {
  try {
    const lead = await db.prepare('SELECT assigned_to FROM leads WHERE id=?').get(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!ownsLead(req, lead) && !(await canSeeLead(req, req.params.id))) return res.status(403).json({ error: 'This lead is outside your scope' });
    const rows = await db.prepare(`SELECT a.*, u.name as created_by_name FROM lead_activities a
      LEFT JOIN users u ON a.created_by=u.id WHERE a.lead_id=? ORDER BY a.created_at DESC LIMIT 50`).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads ───────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const { name, phone, email, whatsapp, course_interest, source, stage, assigned_to, notes, next_contact,
      salutation, first_name, last_name, highest_qualification, city_district, referred_by, training_centre, custom_data } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    const customJson = (custom_data && typeof custom_data === 'object') ? JSON.stringify(custom_data) : (typeof custom_data === 'string' ? custom_data : null);
    const today = todayIST();
    const newStage = stage ? normalizeStage(stage) : 'enquiry';
    if (!newStage) return res.status(400).json({ error: 'Unknown lead stage "' + stage + '".' });
    // A lead created already closed has nothing to follow up.
    const newNext = isClosedStage(newStage) ? null : (next_contact || null);
    if (newNext) {
      const err = nextContactError(newNext, today);
      if (err) return res.status(400).json({ error: err });
    }

    // Enforce Mobile + Email uniqueness (same normalisation as import/PUT).
    const normEmail = (v) => String(v == null ? '' : v).trim().toLowerCase();
    const normPhone = (v) => { const d = String(v == null ? '' : v).replace(/\D/g, ''); return d.length > 10 ? d.slice(-10) : d; };
    const wantEmail = normEmail(email);
    const wantPhone = normPhone(phone);
    if (wantEmail || wantPhone) {
      const existing = await db.prepare('SELECT email, phone FROM leads').all();
      if (wantEmail && existing.some(o => normEmail(o.email) === wantEmail)) {
        return res.status(409).json({ error: 'A lead already exists with this email address.' });
      }
      if (wantPhone && existing.some(o => normPhone(o.phone) === wantPhone)) {
        return res.status(409).json({ error: 'A lead already exists with this mobile number.' });
      }
    }

    const r = await db.prepare("INSERT INTO leads (name,phone,email,whatsapp,course_interest,source,stage,assigned_to,notes,last_contact,next_contact,salutation,first_name,last_name,highest_qualification,city_district,referred_by,training_centre,custom_data,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))")
      .run(name, phone||null, email||null, whatsapp||null, course_interest||null, source||'walk-in', newStage, assigned_to||req.user.id, notes||null, today, newNext,
        salutation||null, first_name||null, last_name||null, highest_qualification||null, city_district||null, referred_by||null, training_centre||null, customJson);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Lead created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/import ────────────────────────────────────────────────────────
router.post('/import',
  upload ? upload.single('file') : (req, res) => res.status(503).json({ error: 'Run: npm install multer xlsx' }),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      if (!rows.length) return res.status(400).json({ error: 'The file has no data rows.' });

      // Normalise before comparing so "  A@B.com " == "a@b.com" and
      // "+91 98765 43210" == "9876543210".
      const normEmail = (v) => String(v == null ? '' : v).trim().toLowerCase();
      // Strip non-digits, then reduce to the last 10 digits so the same Indian
      // mobile matches regardless of a leading country code / trunk prefix
      // ("+91 98765 43210", "919876543210", "09876543210" -> "9876543210").
      const normPhone = (v) => {
        const d = String(v == null ? '' : v).replace(/\D/g, '');
        return d.length > 10 ? d.slice(-10) : d;
      };

      // Pass 1 — parse + basic validation. Nothing is written to the database
      // unless the ENTIRE file passes: any missing name or any duplicate
      // (email/phone) cancels the whole import so the user can fix the sheet
      // and re-upload.
      const parsed = [];
      const errors = [];
      for (const [i, row] of rows.entries()) {
        const rowNo = i + 2; // +1 for the header row, +1 for 1-based row numbers
        const name = String(row['Name']||row['name']||'').trim();
        const phoneRaw = String(row['Phone']||row['phone']||row['Mobile']||row['mobile']||'').trim();
        const emailRaw = String(row['Email']||row['email']||'').trim();
        if (!name) errors.push('Row '+rowNo+': Name is required');
        // Sheets say "Not Interested" / "Hot Lead"; the column used to be lowercased and
        // stored verbatim, which is not a stage. A blank cell is a new enquiry.
        const stageRaw = String(row['Stage']||row['stage']||'').trim();
        const stage = stageRaw ? normalizeStage(stageRaw) : 'enquiry';
        if (!stage) errors.push('Row '+rowNo+': unknown Stage "'+stageRaw+'" (use Enquiry, Lead, Hot Lead, Converted or Not Interested)');
        parsed.push({ rowNo, name, phoneRaw, emailRaw, email: normEmail(emailRaw), phone: normPhone(phoneRaw), stage, row });
      }

      // Pass 2 — duplicate detection.
      const duplicates = [];

      // (a) Duplicates WITHIN the uploaded file. Blank email/phone is ignored
      // (many leads legitimately have only one of the two).
      const seenEmail = new Map(); // normalised email -> first row number
      const seenPhone = new Map();
      for (const p of parsed) {
        if (p.email) {
          if (seenEmail.has(p.email)) duplicates.push('Row '+p.rowNo+': duplicate email "'+p.emailRaw+'" (already on row '+seenEmail.get(p.email)+')');
          else seenEmail.set(p.email, p.rowNo);
        }
        if (p.phone) {
          if (seenPhone.has(p.phone)) duplicates.push('Row '+p.rowNo+': duplicate phone "'+p.phoneRaw+'" (already on row '+seenPhone.get(p.phone)+')');
          else seenPhone.set(p.phone, p.rowNo);
        }
      }

      // (b) Duplicates AGAINST leads already in the database (all owners).
      const existing = await db.prepare('SELECT email, phone FROM leads').all();
      const existEmail = new Set();
      const existPhone = new Set();
      for (const e of existing) {
        const em = normEmail(e.email); if (em) existEmail.add(em);
        const ph = normPhone(e.phone); if (ph) existPhone.add(ph);
      }
      for (const p of parsed) {
        if (p.email && existEmail.has(p.email)) duplicates.push('Row '+p.rowNo+': email "'+p.emailRaw+'" already exists in leads');
        if (p.phone && existPhone.has(p.phone)) duplicates.push('Row '+p.rowNo+': phone "'+p.phoneRaw+'" already exists in leads');
      }

      // Reject the whole file if anything is wrong — import NOTHING.
      if (duplicates.length || errors.length) {
        const parts = [];
        if (duplicates.length) parts.push(duplicates.length+' duplicate'+(duplicates.length>1?'s':''));
        if (errors.length) parts.push(errors.length+' invalid row'+(errors.length>1?'s':''));
        return res.status(400).json({
          error: 'Import cancelled — found '+parts.join(' and ')+'. Remove the duplicate email/phone entries and upload again. Nothing was imported.',
          duplicates,
          errors,
          created: 0,
        });
      }

      // Pass 3 — all clean, insert every row.
      const today = todayIST();
      const insert = db.prepare('INSERT INTO leads (name,phone,email,whatsapp,course_interest,source,stage,assigned_to,notes,last_contact) VALUES (?,?,?,?,?,?,?,?,?,?)');
      let created = 0;
      for (const p of parsed) {
        const row = p.row;
        await insert.run(p.name, p.phoneRaw||null, p.emailRaw||null, row['WhatsApp']||row['whatsapp']||null,
          row['Course']||row['course_interest']||row['Course Interest']||null,
          row['Source']||row['source']||'import',
          p.stage,
          req.user.id, row['Notes']||row['notes']||null, today);
        created++;
      }
      res.json({ created, errors: [], duplicates: [], message: created+' lead'+(created!==1?'s':'')+' imported successfully' });
    } catch (e) { res.status(500).json({ error: e.message }); }
  }
);

// ── PUT /leads/:id ────────────────────────────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const { name, phone, email, whatsapp, course_interest, source, stage, notes, assigned_to, next_contact,
      salutation, first_name, last_name, highest_qualification, city_district, referred_by, training_centre, custom_data } = req.body;
    const prev = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!prev) return res.status(404).json({ error: 'Lead not found' });
    const newStage = stage ? normalizeStage(stage) : null;
    if (stage && !newStage) return res.status(400).json({ error: 'Unknown lead stage "' + stage + '".' });
    // Blank keeps the existing date (as for every field here — see checkFieldEdits); only
    // closing a lead removes it. A date is checked only when it actually changes, so
    // re-saving the form on an already-overdue lead is not refused.
    let newNext = next_contact || prev.next_contact || null;
    if (isClosedStage(newStage || prev.stage)) newNext = null;
    else if (next_contact && next_contact !== prev.next_contact) {
      const err = nextContactError(next_contact, todayIST());
      if (err) return res.status(400).json({ error: err });
    }
    // Field-level Edit vs Update: filling a blank field needs Update Enquiry,
    // changing a field that already has a value needs Edit Enquiry (admins pass).
    const _leadChanges = { name, phone, email, whatsapp, course_interest, source, stage, notes,
      assigned_to, next_contact, salutation, first_name, last_name, highest_qualification,
      city_district, referred_by, training_centre };
    const _fp = await checkFieldEdits(req.user.role, { edit: 'edit_leads', update: 'update_leads' }, prev, _leadChanges);
    if (!_fp.ok) return res.status(403).json({ error: _fp.error });
    const customJson = (custom_data && typeof custom_data === 'object') ? JSON.stringify(custom_data) : (typeof custom_data === 'string' ? custom_data : null);

    // Enforce Mobile + Email uniqueness: block if another lead already uses the
    // same email/phone. Normalise the same way the import does so
    // "+91 98765 43210" == "9876543210" and " A@B.com " == "a@b.com".
    const normEmail = (v) => String(v == null ? '' : v).trim().toLowerCase();
    const normPhone = (v) => { const d = String(v == null ? '' : v).replace(/\D/g, ''); return d.length > 10 ? d.slice(-10) : d; };
    const wantEmail = normEmail(email);
    const wantPhone = normPhone(phone);
    if (wantEmail || wantPhone) {
      const others = await db.prepare('SELECT email, phone FROM leads WHERE id<>?').all(req.params.id);
      if (wantEmail && others.some(o => normEmail(o.email) === wantEmail)) {
        return res.status(409).json({ error: 'Another lead already uses this email address.' });
      }
      if (wantPhone && others.some(o => normPhone(o.phone) === wantPhone)) {
        return res.status(409).json({ error: 'Another lead already uses this mobile number.' });
      }
    }

    await db.prepare(`UPDATE leads SET
      name=COALESCE(?,name), phone=COALESCE(?,phone), email=COALESCE(?,email),
      whatsapp=COALESCE(?,whatsapp), course_interest=COALESCE(?,course_interest),
      source=COALESCE(?,source), stage=COALESCE(?,stage), notes=COALESCE(?,notes),
      assigned_to=COALESCE(?,assigned_to), next_contact=?,
      salutation=COALESCE(?,salutation), first_name=COALESCE(?,first_name), last_name=COALESCE(?,last_name),
      highest_qualification=COALESCE(?,highest_qualification), city_district=COALESCE(?,city_district),
      referred_by=COALESCE(?,referred_by), training_centre=COALESCE(?,training_centre),
      custom_data=COALESCE(?,custom_data),
      updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
    ).run(name||null,phone||null,email||null,whatsapp||null,course_interest||null,
          source||null,newStage,notes||null,assigned_to||null,newNext,
          salutation||null,first_name||null,last_name||null,highest_qualification||null,
          city_district||null,referred_by||null,training_centre||null,customJson,req.params.id);
    // last_contact is deliberately not stamped here any more: fixing a phone number or
    // changing the owner is not contacting the lead. Real contact (follow-up, call notes,
    // SMS, WhatsApp, email, payment link) still sets it in its own route.
    if (newStage && prev.stage !== newStage) await logActivity(req.params.id,'stage_change','Stage changed: '+prev.stage+' → '+newStage, req.user.id);
    res.json({ message: 'Lead updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/followup ──────────────────────────────────────────────────
// A follow-up is a real contact, so it stamps last_contact. While the lead stays open the
// next follow-up date is required — that is what keeps it on the Follow-up Due list
// instead of dropping back to Unscheduled. Closing the lead (Converted / Not Interested)
// clears the date and takes it off the list.
router.post('/:id/followup', async (req, res) => {
  try {
    const { notes, next_contact, stage } = req.body;
    const lead = await db.prepare('SELECT id, stage, assigned_to FROM leads WHERE id=?').get(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    if (!ownsLead(req, lead) && !(await canSeeLead(req, lead.id))) return res.status(403).json({ error: 'This lead is outside your scope' });
    const newStage = stage ? normalizeStage(stage) : null;
    if (stage && !newStage) return res.status(400).json({ error: 'Unknown lead stage "' + stage + '".' });
    const closing = isClosedStage(newStage || lead.stage);
    const today = todayIST();
    if (!closing) {
      if (!next_contact) return res.status(400).json({ error: 'Please choose the next follow-up date.' });
      const err = nextContactError(next_contact, today);
      if (err) return res.status(400).json({ error: err });
    }
    await db.prepare("UPDATE leads SET notes=COALESCE(?,notes), last_contact=?, stage=COALESCE(?,stage), next_contact=?, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?")
      .run(notes||null, today, newStage, closing ? null : next_contact, lead.id);
    if (notes) await logActivity(lead.id,'followup',notes,req.user.id);
    if (newStage && newStage !== lead.stage) await logActivity(lead.id,'stage_change','Stage changed: '+lead.stage+' → '+newStage,req.user.id);
    res.json({ message: 'Follow-up logged' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pull the human-readable reason out of an Exotel error response. Exotel answers
// with JSON on some endpoints and a Twilio-style XML envelope on others, both
// carrying a RestException; anything else we cannot interpret, so return '' and
// let the caller fall back to the bare HTTP status.
function exotelReason(raw) {
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    const ex = j.RestException || (j.response && j.response.RestException);
    const msg = (ex && (ex.Message || ex.message)) || j.Message || j.message;
    if (msg) return String(msg).trim();
  } catch (e) { /* not JSON — fall through to XML */ }
  const m = String(raw).match(/<Message>([\s\S]*?)<\/Message>/i);
  return m ? m[1].trim() : '';
}

// ── POST /leads/:id/call — Exotel click-to-call ───────────────────────────────
router.post('/:id/call', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    if (!l.phone) return res.status(400).json({ error: 'No phone number' });
    // Call-storm guard (2026-08-24): one lead received ~90 real Exotel calls in
    // ~6 seconds from rapid re-triggers of the Call button. Each connect costs
    // money, so refuse a repeat call to the same lead by the same user within 15s.
    const recentCall = await db.prepare(
      "SELECT 1 FROM lead_activities WHERE lead_id=? AND created_by=? AND type='call' AND note LIKE 'Call initiated%' AND created_at::timestamp > now() - interval '15 seconds' LIMIT 1"
    ).get(l.id, req.user.id);
    if (recentCall) return res.status(429).json({ error: 'A call to this lead was just started. Please wait a few seconds before calling again.' });
    const sid=process.env.EXOTEL_SID, key=process.env.EXOTEL_API_KEY, token=process.env.EXOTEL_API_TOKEN;
    const subdomain=process.env.EXOTEL_SUBDOMAIN||'api.exotel.com';
    if (!sid||!key||!token) {
      await logActivity(l.id,'call','Call attempted (Exotel not configured)',req.user.id);
      return res.status(400).json({ error: 'Exotel not configured. Set credentials in Settings → Integrations.' });
    }
    // Agent-first routing: Exotel rings the CALLING user's OWN phone first (the
    // "From" leg), pulled automatically from their profile, then dials the lead.
    const me = await db.prepare('SELECT phone FROM users WHERE id=?').get(req.user.id);
    const agentRaw = me && me.phone ? String(me.phone) : '';
    if (!agentRaw) {
      await logActivity(l.id,'call','Call attempted (no phone on caller profile)',req.user.id);
      return res.status(400).json({ error: 'Your profile has no phone number. Ask an admin to add it in Settings → Users so calls can ring your phone.' });
    }
    // CallerId = the virtual number this user is ASSIGNED to in Settings → Call
    // Configuration. Falls back to the default Exotel Caller ID if unassigned.
    let callerId = process.env.EXOTEL_CALLER_ID || '';
    try {
      const vn = await db.prepare(`
        SELECT vn.number FROM call_number_users cnu
        JOIN call_virtual_numbers vn ON vn.id = cnu.virtual_number_id
        WHERE cnu.user_id = ? AND vn.active = TRUE
        ORDER BY vn.id LIMIT 1
      `).get(req.user.id);
      if (vn && vn.number) callerId = String(vn.number);
    } catch (e) { /* tables may not exist yet — use the default caller id */ }
    if (!callerId) {
      await logActivity(l.id,'call','Call attempted (no virtual number assigned)',req.user.id);
      return res.status(400).json({ error: 'No virtual number is assigned to you. Ask an admin to assign one in Settings → Call Configuration.' });
    }
    const agentFrom = '0'+agentRaw.replace(/\D/g,'').replace(/^0/,'91');
    const cleanPhone = l.phone.replace(/\D/g,'').replace(/^0/,'91');
    const url = `https://${subdomain}/v1/Accounts/${sid}/Calls/connect.json`;
    // Record:'true' is required — Exotel's connect API does NOT record calls by
    // default, which would leave every ERP-initiated call without a recording.
    // From = the agent's own phone (rung first); CallerId = the assigned virtual number.
    const body = new URLSearchParams({ From: agentFrom, To: '0'+cleanPhone, CallerId: callerId, Record: 'true', RecordingChannels: 'dual' });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const r = await fetch(url, { method:'POST', body, headers:{'Content-Type':'application/x-www-form-urlencoded','Authorization':`Basic ${auth}`} });
    const rawBody = await r.text().catch(() => '');
    if (!r.ok) {
      // Exotel explains itself in the response body, which used to be thrown away —
      // the telecaller just saw "Exotel error: 500" and the reason was unrecoverable
      // (2026-09-04). The body is JSON on some endpoints and XML on others, so try
      // both and fall back to the bare status when neither parses.
      const reason = exotelReason(rawBody);
      console.error('[Exotel] connect.json HTTP', r.status, 'CallerId', callerId, 'From', agentFrom, '->', rawBody.slice(0, 500));
      await logActivity(l.id, 'call', 'Call failed — ' + (reason || 'Exotel HTTP ' + r.status), req.user.id);
      return res.status(400).json({ error: reason ? 'Exotel: ' + reason : 'Exotel error: ' + r.status });
    }
    // Keep Exotel's call id so a failed call can be traced back to its record at
    // /v1/Accounts/<sid>/Calls/<Sid>.json. The note must still start with
    // "Call initiated" — the call-storm guard above matches on that prefix.
    let callSid = '';
    try { const j = JSON.parse(rawBody); callSid = (j.Call && j.Call.Sid) || ''; } catch (e) { /* not JSON — no Sid to keep */ }
    await logActivity(l.id,'call','Call initiated to '+l.phone+(callSid ? ' ['+callSid+']' : ''),req.user.id);
    // NOTE (2026-08-24): last_contact is intentionally NOT set here. Dialing is
    // not contact — unanswered/switched-off calls were marking the lead as
    // contacted, which silently dropped it from the Follow-up Queue for 3 days
    // ("lead disappears after calling"). It is set in /call-notes instead,
    // when the telecaller confirms the outcome of the call.
    res.json({ message: 'Call initiated to '+l.phone });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/call-notes — log notes after ending a call ───────────────
router.post('/:id/call-notes', async (req, res) => {
  try {
    const notes = (req.body && req.body.notes || '').trim();
    if (!notes) return res.status(400).json({ error: 'Notes are required' });
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    await logActivity(l.id,'call','Call notes: '+notes,req.user.id);
    // Saving call notes is the point where the call outcome is known, so this —
    // not the dial in /call — is what counts as contact for the Follow-up Queue.
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'Call notes saved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/sms ───────────────────────────────────────────────────────
router.post('/:id/sms', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });
    if (!l.phone) return res.status(400).json({ error: 'No phone number' });
    const result = await notify.sendSMS(l.phone, message);
    if (result.skipped) return res.status(400).json({ error: 'SMS is not configured (missing SMS provider credentials)' });
    if (result.error) return res.status(502).json({ error: 'SMS send failed: ' + result.error });
    await logActivity(l.id,'sms','SMS: '+message.slice(0,100),req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'SMS sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/whatsapp ──────────────────────────────────────────────────
router.post('/:id/whatsapp', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Message is required' });
    const phone = l.whatsapp || l.phone;
    if (!phone) return res.status(400).json({ error: 'No phone number' });
    const result = await notify.sendWhatsAppText(phone, message);
    if (result.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
    if (result.error || result.ok !== true) return res.status(502).json({ error: 'WhatsApp NOT delivered: ' + (result.error || result.info || 'this contact has no open 24-hour session — they must message us first, or use an approved template') });
    await logActivity(l.id,'whatsapp','WhatsApp to '+phone+': '+message.slice(0,80),req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'WhatsApp sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/email ─────────────────────────────────────────────────────
router.post('/:id/email', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { subject, body } = req.body;
    if (!subject||!body) return res.status(400).json({ error: 'Subject and body required' });
    if (!l.email) return res.status(400).json({ error: 'No email address for this lead' });
    // Open/click tracking: a random UUID identifies this send — it exposes
    // nothing about the lead or our data to the recipient or third parties.
    const trackUuid = require('crypto').randomUUID();
    // Tracking links must be publicly reachable (Gmail fetches the pixel via
    // Google's proxy servers, which can never reach localhost). PUBLIC_BASE_URL
    // in .env wins; the browser origin is only a dev fallback.
    const base = (process.env.PUBLIC_BASE_URL || req.headers.origin || (req.protocol + '://' + req.get('host'))).replace(/\/$/, '');
    let html = `<p>Dear ${l.name},</p>${body}<br><p>— Rooman Technologies</p>`;
    html = html.replace(/href="(https?:\/\/[^"]+)"/g, (m, u) =>
      'href="' + base + '/api/track/email/click/' + trackUuid + '?u=' + encodeURIComponent(u) + '"');
    html += `<img src="${base}/api/track/email/open/${trackUuid}" width="1" height="1" style="display:none" alt="">`;
    // Plain-text copy of the body so the thread view can show what was written
    const bodyText = String(body).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3000);
    try {
      await db.prepare("INSERT INTO email_tracking (uuid, lead_id, subject, body, sent_at) VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))").run(trackUuid, l.id, subject, bodyText);
    } catch (e) { /* tracking is best-effort */ }
    const result = await notify.sendEmail(l.email, subject, html);
    if (result.skipped) return res.status(400).json({ error: 'Email is not configured (missing SMTP credentials)' });
    if (result.error) return res.status(502).json({ error: 'Email send failed: ' + result.error });
    await logActivity(l.id,'email','Email: '+subject,req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'Email sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leads/:id/razorpay — create payment link ────────────────────────────
router.post('/:id/razorpay', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const rpKey=process.env.RAZORPAY_KEY_ID, rpSecret=process.env.RAZORPAY_KEY_SECRET;
    if (!rpKey||!rpSecret) return res.status(400).json({ error: 'Razorpay not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env' });
    const { amount, description } = req.body;
    if (!amount) return res.status(400).json({ error: 'Amount is required' });
    const payload = {
      amount: Math.round(parseFloat(amount)*100),
      currency: 'INR',
      description: description||(l.course_interest||'Course Registration')+' — '+l.name,
      customer: { name: l.name, contact: l.phone||undefined, email: l.email||undefined },
      notify: { sms: false, email: false },
      reminder_enable: true,
      notes: { lead_id: String(l.id), course: l.course_interest||'' }
    };
    const auth = Buffer.from(rpKey+':'+rpSecret).toString('base64');
    const rpRes = await fetch('https://api.razorpay.com/v1/payment_links', {
      method:'POST', headers:{'Authorization':'Basic '+auth,'Content-Type':'application/json'}, body:JSON.stringify(payload)
    });
    const rpData = await rpRes.json();
    if (!rpRes.ok) return res.status(400).json({ error: rpData.error?.description||'Razorpay error' });
    const shortUrl = rpData.short_url;
    await logActivity(l.id,'razorpay','Payment link ₹'+amount+': '+shortUrl+' ['+rpData.id+']',req.user.id);
    if (l.phone) {
      const textMsg = 'Dear '+l.name+', complete your registration for '+(l.course_interest||'Rooman Technologies')+': '+shortUrl;
      notify.sendSMS(l.phone, textMsg).catch(()=>{});
      notify.sendWhatsAppText(l.whatsapp||l.phone, textMsg).catch(()=>{});
    }
    if (l.email) {
      notify.sendEmail(l.email, 'Complete Your Registration — Rooman Technologies',
        `<p>Dear ${l.name},</p>
         <p>Thank you for your interest in <strong>${l.course_interest||'our programs'}</strong> at Rooman Technologies.</p>
         <p>Please complete your registration payment of <strong>₹${Number(amount).toLocaleString('en-IN')}</strong> using the secure link below:</p>
         <p><a href="${shortUrl}">${shortUrl}</a></p>
         <br><p>— Rooman Technologies</p>`
      ).catch(()=>{});
    }
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'Payment link created and sent', url: shortUrl, id: rpData.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/razorpay-status — check payment links & record payments ───
router.get('/:id/razorpay-status', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const rpKey=process.env.RAZORPAY_KEY_ID, rpSecret=process.env.RAZORPAY_KEY_SECRET;
    if (!rpKey||!rpSecret) return res.json({ links: [] });
    const acts = await db.prepare("SELECT id, note, created_at FROM lead_activities WHERE lead_id=? AND type='razorpay' ORDER BY created_at DESC").all(l.id);
    if (!acts.length) return res.json({ links: [] });
    const auth = Buffer.from(rpKey+':'+rpSecret).toString('base64');
    const hdrs = { 'Authorization': 'Basic '+auth };
    const istStamp = (epoch) => epoch ? new Date(epoch*1000).toLocaleString('sv-SE',{ timeZone:'Asia/Kolkata' }).slice(0,16) : null;
    // Legacy activity notes lack the plink id — resolve them by matching short_url
    // against the account's recent payment links (fetched at most once).
    let listCache = null;
    async function fetchList() {
      if (listCache) return listCache;
      // Razorpay's list endpoint errors on large counts — page through 25 at a time.
      listCache = [];
      try {
        for (let skip = 0; skip < 100; skip += 25) {
          const r = await fetch('https://api.razorpay.com/v1/payment_links?count=25&skip='+skip, { headers: hdrs });
          const d = await r.json();
          if (!r.ok || !Array.isArray(d.payment_links) || !d.payment_links.length) break;
          listCache = listCache.concat(d.payment_links);
          if (d.payment_links.length < 25) break;
        }
      } catch (e) {}
      return listCache;
    }
    const links = [];
    for (const a of acts) {
      const idMatch = (a.note||'').match(/\[(plink_\w+)\]/);
      const urlMatch = (a.note||'').match(/https:\/\/rzp\.io\/[^\s\]]+/);
      const shortUrl = urlMatch ? urlMatch[0] : null;
      let pl = null;
      if (idMatch) {
        try {
          const r = await fetch('https://api.razorpay.com/v1/payment_links/'+idMatch[1], { headers: hdrs });
          const d = await r.json();
          if (r.ok) pl = d;
        } catch (e) {}
      } else if (shortUrl) {
        pl = (await fetchList()).find(x => x.short_url === shortUrl) || null;
      }
      if (!pl) { if (shortUrl) links.push({ short_url: shortUrl, status: 'unknown', sent_at: a.created_at }); continue; }
      let paidAt = null, payment = null;
      if (pl.status === 'paid') {
        // List-matched (legacy) links come with an empty/missing payments array — fetch the full link.
        if (!Array.isArray(pl.payments) || !pl.payments.length) {
          try {
            const r = await fetch('https://api.razorpay.com/v1/payment_links/'+pl.id, { headers: hdrs });
            const d = await r.json();
            if (r.ok) pl = d;
          } catch (e) {}
        }
        const pay = Array.isArray(pl.payments) ? pl.payments.find(p => p.status === 'captured') || pl.payments[0] : null;
        paidAt = istStamp((pay && pay.created_at) || pl.updated_at);
        // Pull the full payment entity — every detail Razorpay exposes to merchants.
        // (The payer's bank name / account last-digits / account-holder name are shown
        // only inside the payer's own UPI app; Razorpay's API does not provide them.)
        if (pay && pay.payment_id) {
          try {
            const r = await fetch('https://api.razorpay.com/v1/payments/'+pay.payment_id+'?expand[]=card', { headers: hdrs });
            const p = await r.json();
            if (r.ok) {
              const acq = p.acquirer_data || {};
              payment = {
                id: p.id, order_id: p.order_id || null, method: p.method || null, status: p.status || null,
                vpa: p.vpa || null, contact: p.contact || null,
                email: (p.email && p.email !== 'void@razorpay.com') ? p.email : null,
                bank: p.bank || null, wallet: p.wallet || null,
                rrn: acq.rrn || null, bank_txn_id: acq.bank_transaction_id || null,
                upi_txn_id: acq.upi_transaction_id || null, auth_code: acq.auth_code || null,
                upi_flow: (p.upi && p.upi.flow) || null,
                payer_account_type: (p.upi && p.upi.payer_account_type) || null,
                fee: p.fee != null ? p.fee/100 : null, tax: p.tax != null ? p.tax/100 : null,
                currency: p.currency || 'INR', international: !!p.international,
                amount_refunded: p.amount_refunded ? Math.round(p.amount_refunded/100) : 0,
                refund_status: p.refund_status || null,
                card: p.card ? { last4: p.card.last4 || null, network: p.card.network || null, type: p.card.type || null, issuer: p.card.issuer || null, name: p.card.name || null } : null
              };
            }
          } catch (e) {}
        }
      }
      links.push({
        plink_id: pl.id, short_url: pl.short_url, status: pl.status,
        amount: Math.round((pl.amount||0)/100), amount_paid: Math.round((pl.amount_paid||0)/100),
        description: pl.description || null,
        customer: pl.customer ? { name: pl.customer.name || null, email: pl.customer.email || null, contact: pl.customer.contact || null } : null,
        paid_at: paidAt, sent_at: a.created_at, payment
      });
      // First time we see a link paid, record it permanently in the activity log.
      if (pl.status === 'paid') {
        const seen = await db.prepare("SELECT id FROM lead_activities WHERE lead_id=? AND type='payment' AND note LIKE ?").get(l.id, '%'+pl.id+'%');
        if (!seen) {
          const bits = ['Payment received ₹'+Math.round((pl.amount_paid||pl.amount||0)/100)+' via Razorpay'];
          if (payment && payment.method) bits.push((payment.method||'').toUpperCase()+(payment.vpa ? ' '+payment.vpa : ''));
          if (payment && payment.rrn) bits.push('Ref '+payment.rrn);
          bits.push('paid on '+paidAt);
          await logActivity(l.id, 'payment', bits.join(' · ')+' ['+pl.id+']', req.user.id);
        }
      }
    }
    res.json({ links });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/email-thread — sent (with open/click status) + received ───
router.get('/:id/email-thread', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    if (!l.email) return res.json({ sent: [], received: [], imap_error: null, note: 'No email address for this lead' });
    // Sent emails with tracking data
    let sent = [];
    try {
      sent = await db.prepare('SELECT uuid, subject, body, sent_at, open_count, first_opened_at, last_opened_at, click_count, first_clicked_at FROM email_tracking WHERE lead_id=? ORDER BY sent_at').all(l.id);
      sent = sent.map(s => ({ ...s, open_count: Number(s.open_count), click_count: Number(s.click_count) }));
    } catch (e) {}
    // Legacy sent emails logged before tracking existed
    let legacy = [];
    try {
      legacy = await db.prepare("SELECT note, created_at FROM lead_activities WHERE lead_id=? AND type='email' ORDER BY created_at").all(l.id);
      if (sent.length) legacy = legacy.filter(a => a.created_at < sent[0].sent_at);
    } catch (e) {}
    // Received emails via IMAP (replies from the lead's address)
    let received = [], imap_error = null;
    try {
      received = await notify.fetchEmailsFrom(l.email, 20);
    } catch (e) { imap_error = e.message; }
    res.json({ email: l.email, sent, legacy, received, imap_error });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Fetches this lead's WATI conversation and derives the 24-hour session state.
// WhatsApp only allows free-text (session) messages within 24h of the contact's
// last incoming message — outside that window only Meta-approved templates deliver.
async function getWaThread(l) {
  const phone = (l.whatsapp || l.phone || '').replace(/\D/g, '');
  if (!phone) throw Object.assign(new Error('No phone number for this lead'), { status: 400 });
  const wa = phone.length === 10 ? '91' + phone : phone;
  const WATI_API_URL = process.env.WATI_API_URL, WATI_API_TOKEN = process.env.WATI_API_TOKEN;
  if (!WATI_API_URL || !WATI_API_TOKEN) throw Object.assign(new Error('WhatsApp (WATI) is not configured'), { status: 400 });
  const r = await fetch(`${WATI_API_URL}/api/v1/getMessages/${wa}?pageSize=100`, { headers: { Authorization: 'Bearer ' + WATI_API_TOKEN } });
  if (!r.ok) throw Object.assign(new Error('WATI error: ' + r.status), { status: 502 });
  const j = await r.json();
  const items = (j.messages && j.messages.items) || [];
  // Keep only real messages (chat + template broadcasts); drop ticket/system events.
  const msgs = items
    .filter(m => m.eventType === 'message' || m.eventType === 'broadcastMessage')
    .map(m => ({
      direction: m.owner === false ? 'received' : 'sent',
      text: m.text || m.finalText || '[media / non-text message]',
      status: m.statusString || null,
      operator: m.operatorName || null,
      created: m.created
    }))
    .sort((a, b) => new Date(a.created) - new Date(b.created));
  const lastIncoming = msgs.filter(m => m.direction === 'received').map(m => m.created).pop() || null;
  const ageMs = lastIncoming ? Date.now() - new Date(lastIncoming).getTime() : Infinity;
  const open = ageMs < 24 * 60 * 60 * 1000;
  const session = {
    open,
    last_incoming: lastIncoming,
    hours_left: open ? Math.max(0, Math.round((24 * 60 * 60 * 1000 - ageMs) / 36e5 * 10) / 10) : 0
  };
  return { number: wa, messages: msgs, session };
}

// ── GET /leads/:id/whatsapp-thread — live WATI conversation (sent + received) ─
router.get('/:id/whatsapp-thread', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    res.json(await getWaThread(l));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── GET /leads/:id/whatsapp-session — is the 24h free-text window open? ──────
router.get('/:id/whatsapp-session', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    res.json((await getWaThread(l)).session);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ── POST /leads/:id/whatsapp-template — send a Meta-APPROVED WATI template ───
// Unlike /:id/whatsapp (session free-text), templates deliver at any time.
router.post('/:id/whatsapp-template', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const { template_name, params } = req.body;
    if (!template_name) return res.status(400).json({ error: 'template_name is required' });
    const phone = l.whatsapp || l.phone;
    if (!phone) return res.status(400).json({ error: 'No phone number' });
    // Only allow templates that actually exist and are APPROVED — anything else
    // would be silently rejected by Meta.
    const approved = await notify.listWatiApprovedTemplates();
    const tpl = approved.find(t => t.name === template_name);
    if (!tpl) return res.status(400).json({ error: 'Template "' + template_name + '" is not an APPROVED WhatsApp template' });
    const result = await notify.sendWhatsApp(phone, template_name, params && typeof params === 'object' ? params : []);
    if (result.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
    if (result.error || result.ok !== true) return res.status(502).json({ error: 'WhatsApp template NOT sent: ' + (result.error || result.info || 'WATI rejected the send') });
    // Log the rendered body (best effort) so the activity trail shows real content.
    let preview = tpl.body || template_name;
    const vals = Object.values(params || {});
    for (const [k, v] of Object.entries(params || {})) preview = preview.split('{{' + k + '}}').join(String(v));
    // Some templates use positional {{1}},{{2}} placeholders in the body even
    // though their param names differ — fill those by order too.
    preview = preview.replace(/\{\{(\d+)\}\}/g, (m, n) => vals[Number(n) - 1] !== undefined ? String(vals[Number(n) - 1]) : m);
    await logActivity(l.id, 'whatsapp', 'WhatsApp template "' + template_name + '" to ' + phone + ': ' + preview.slice(0, 120), req.user.id);
    await db.prepare("UPDATE leads SET last_contact=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE id=?").run(l.id);
    res.json({ message: 'WhatsApp template sent', result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/call-log — Exotel call history for this lead's number ─────
router.get('/:id/call-log', async (req, res) => {
  try {
    const l = await db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lead not found' });
    const digits = (l.phone || l.whatsapp || '').replace(/\D/g, '').slice(-10);
    if (!digits) return res.status(400).json({ error: 'No phone number for this lead' });
    const sid = process.env.EXOTEL_SID, key = process.env.EXOTEL_API_KEY, token = process.env.EXOTEL_API_TOKEN;
    const subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
    if (!sid || !key || !token) return res.status(400).json({ error: 'Exotel not configured' });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const r = await fetch(`https://${subdomain}/v1/Accounts/${sid}/Calls.json?PageSize=100&SortBy=DateCreated:desc`, { headers: { Authorization: `Basic ${auth}` } });
    if (!r.ok) return res.status(502).json({ error: 'Exotel error: ' + r.status });
    const j = await r.json();
    // Only calls where this lead's 10-digit number is the caller or the callee
    const calls = (j.Calls || []).filter(c => {
      const to = (c.To || '').replace(/\D/g, ''), from = (c.From || '').replace(/\D/g, '');
      return to.endsWith(digits) || from.endsWith(digits);
    }).map(c => ({
      sid: c.Sid, from: c.From, to: c.To, status: c.Status,
      duration: Number(c.Duration) || 0,
      date: c.DateCreated || c.StartTime || '',
      direction: String(c.Direction || '').includes('inbound') ? 'incoming' : 'outgoing',
      has_recording: !!c.RecordingUrl
    }));
    res.json({ phone: digits, calls });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leads/:id/call-recording/:sid — stream the Exotel call recording ────
router.get('/:id/call-recording/:sid', async (req, res) => {
  try {
    const callSid = String(req.params.sid).replace(/[^A-Za-z0-9]/g, '');
    const sid = process.env.EXOTEL_SID, key = process.env.EXOTEL_API_KEY, token = process.env.EXOTEL_API_TOKEN;
    const subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
    if (!sid || !key || !token) return res.status(400).json({ error: 'Exotel not configured' });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const r = await fetch(`https://${subdomain}/v1/Accounts/${sid}/Calls/${callSid}.json`, { headers: { Authorization: `Basic ${auth}` } });
    if (!r.ok) return res.status(502).json({ error: 'Exotel error: ' + r.status });
    const j = await r.json();
    const url = j.Call && j.Call.RecordingUrl;
    if (!url) return res.status(404).json({ error: 'No recording available for this call' });
    // Only proxy Exotel-hosted recording URLs (SSRF guard)
    if (!/^https:\/\/[a-z0-9.-]+\.exotel\.(com|in)\//i.test(url)) return res.status(400).json({ error: 'Unexpected recording URL' });
    const rec = await fetch(url, { headers: { Authorization: `Basic ${auth}` } });
    if (!rec.ok) {
      const hint = (await rec.text().catch(() => '')).slice(0, 120);
      if (/invalid ip/i.test(hint)) return res.status(502).json({ error: 'Exotel blocked the download: this server\'s IP is not whitelisted. Add it in Exotel dashboard → Settings → API Settings → IP Whitelisting.' });
      return res.status(502).json({ error: 'Recording fetch failed: ' + rec.status + (hint ? ' — ' + hint : '') });
    }
    const buf = Buffer.from(await rec.arrayBuffer());
    res.setHeader('Content-Type', rec.headers.get('content-type') || 'audio/mpeg');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /leads/:id — ADMIN ONLY. Removes the lead/enquiry and its activity
// trail; email_tracking rows cascade automatically (ON DELETE CASCADE).
// Irreversible — gated behind an admin-only button + confirmation on the client.
router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const id = req.params.id;
    const lead = await db.prepare('SELECT id FROM leads WHERE id=?').get(id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    try { await db.prepare('DELETE FROM lead_activities WHERE lead_id=?').run(id); } catch (e) {}
    await db.prepare('DELETE FROM leads WHERE id=?').run(id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete lead: ' + err.message });
  }
});

module.exports = router;
// Shared with routes/lead-reports.js so the report builder honours exactly the
// same lead visibility rules as the Leads list — one implementation, not two.
module.exports.leadScopeSQL = leadScopeSQL;
module.exports.seesAllLeads = seesAllLeads;

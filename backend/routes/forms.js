// Form Builder — staff design their own enquiry forms; walk-ins fill them by
// scanning a QR code.
//
// Two audiences in one router, and the split is deliberate:
//   /public/*  — NO authentication. This is what the QR code points at, so it
//                must work for a stranger standing at the front desk with a
//                phone. It exposes ONLY published forms and only the fields
//                needed to render them (never created_by, never responses).
//   everything else — staff, behind authenticate + the Leads matrix permissions,
//                because a form is a lead-capture instrument and whoever may
//                work leads may shape how they arrive.
//
// A submission is stored verbatim in form_responses (with a snapshot of each
// field's label and type, so later edits to the form never orphan an old
// answer) and — unless the form opts out — is ALSO converted into a leads row
// so it lands in the existing Leads & Enquiries pipeline instead of a silo.
const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm, can } = require('../middleware/perm');
const { todayIST, nowIST } = require('../lib/ist');

const router = express.Router();

// Field types the builder can produce. `input` types collect an answer;
// 'heading' is decoration and 'hidden' carries a fixed value (e.g. a campaign
// tag) that the person filling the form never sees.
const FIELD_TYPES = new Set([
  'name', 'text', 'paragraph', 'email', 'phone', 'parent_phone', 'number',
  'dropdown', 'radio', 'checkbox', 'date', 'rating', 'consent',
  'heading', 'hidden'
]);
const NON_INPUT = new Set(['heading']);
const NEEDS_OPTIONS = new Set(['dropdown', 'radio', 'checkbox']);

// Lead columns a field may be mapped onto. Anything not mapped still reaches the
// lead as a key in `custom_data`, so no answer is ever silently dropped just
// because nobody set up a mapping. Notes is kept clean for counsellors — it only
// receives a field explicitly mapped to it (see createLeadFromAnswers).
const LEAD_TARGETS = new Set([
  'name', 'phone', 'email', 'whatsapp', 'course_interest', 'city_district',
  'highest_qualification', 'referred_by', 'training_centre', 'notes'
]);

// Types that map onto a lead column on their own, so the common case (name /
// phone / email) needs no configuration in the builder at all.
const IMPLICIT_MAP = { name: 'name', email: 'email', phone: 'phone' };

function clean(v, max = 500) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, max);
}

function parseJson(s, fallback) {
  try { return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; }
}

// ── Field normalisation ──────────────────────────────────────────────────────
// The builder is a browser and browsers can be lied to, so the server rebuilds
// every field from scratch rather than trusting the shape it was handed. An
// unknown type is coerced to 'text' instead of rejected: a form the user has
// been editing for ten minutes should never fail to save over one bad field.
function normalizeFields(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw.slice(0, 60).map((f, i) => {
    const type = FIELD_TYPES.has(f && f.type) ? f.type : 'text';
    let id = clean(f && f.id, 40) || ('f' + (i + 1));
    id = id.replace(/[^a-zA-Z0-9_-]/g, '') || ('f' + (i + 1));
    while (seen.has(id)) id = id + '_' + (i + 1);
    seen.add(id);
    const options = NEEDS_OPTIONS.has(type)
      ? (Array.isArray(f.options) ? f.options.map(o => clean(o, 120)).filter(Boolean).slice(0, 40) : [])
      : [];
    const mapTo = LEAD_TARGETS.has(f && f.map_to) ? f.map_to : (IMPLICIT_MAP[type] || null);
    return {
      id,
      type,
      label: clean(f && f.label, 200) || 'Untitled',
      placeholder: clean(f && f.placeholder, 200),
      help: clean(f && f.help, 300),
      required: NON_INPUT.has(type) ? false : !!(f && f.required),
      options,
      value: type === 'hidden' ? clean(f && f.value, 300) : null,
      map_to: NON_INPUT.has(type) ? null : mapTo,
    };
  });
}

function normalizeSettings(raw) {
  const s = (raw && typeof raw === 'object') ? raw : {};
  let redirect = clean(s.redirect_url, 500);
  // Only http(s) — a javascript: or data: URL here would be a stored XSS aimed
  // at whoever fills the form.
  if (redirect && !/^https?:\/\//i.test(redirect)) redirect = null;
  return {
    thank_you: clean(s.thank_you, 500) || 'Thank you! Your response has been recorded.',
    redirect_url: redirect,
    notify_email: clean(s.notify_email, 160),
    create_lead: s.create_lead === false ? false : true,
    lead_source: clean(s.lead_source, 40) || 'walk-in',
    submit_label: clean(s.submit_label, 40) || 'Submit',
    // Form owner — see the ownership block below. null = nobody owns this form,
    // which is exactly the behaviour that existed before this setting.
    owner_id: (Number.isInteger(Number(s.owner_id)) && Number(s.owner_id) > 0) ? Number(s.owner_id) : null,
  };
}

// Slugs are what a walk-in's phone actually requests (/f/<slug>), so they are
// readable-but-unguessable: the title, plus a random tail so an unpublished or
// retired form can't be found by typing its name.
async function makeSlug(title) {
  const base = String(title || 'form').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'form';
  for (let i = 0; i < 8; i++) {
    const slug = base + '-' + Math.random().toString(36).slice(2, 8);
    const hit = await db.prepare('SELECT id FROM forms WHERE slug=?').get(slug);
    if (!hit) return slug;
  }
  return base + '-' + Date.now().toString(36);
}

function shapeForm(row, extra) {
  return Object.assign({
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    fields: parseJson(row.fields, []),
    settings: normalizeSettings(parseJson(row.settings, {})),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    published_at: row.published_at,
  }, extra || {});
}

// ── Form ownership ───────────────────────────────────────────────────────────
// A form may name ONE staff user as its owner (settings.owner_id, set by an
// admin in Form settings). Ownership does exactly two things:
//
//   1. Every lead this form creates is assigned to that user, so the enquiry
//      lands in the owner's pipeline with the owner's name already filled in
//      instead of arriving unassigned for somebody to notice and claim.
//   2. The owner may OPEN this form and its responses READ-ONLY, even if their
//      role has no "View Enquiry Forms" tick in Settings → User Roles. Naming
//      someone the owner is pointless if they cannot see what they now own, and
//      widening the whole role's view_forms would show them every other form
//      too.
//
// Ownership never grants editing. Creating, editing, publishing and deleting a
// form are requireRole('admin') on the write routes below — deliberately NOT a
// matrix permission, because the matrix is editable from Settings and could be
// widened without anyone noticing. Do not "simplify" those guards back to
// requirePerm('edit_forms').
function ownerIdOf(row) {
  const n = Number(parseJson(row && row.settings, {}).owner_id);
  return (Number.isInteger(n) && n > 0) ? n : null;
}

// Does this user's ROLE grant the Forms module at large? Admin always passes.
function seesAllForms(req) { return can(req.user.role, 'view_forms'); }

// Read access to ONE form: the role's view_forms tick, or being its owner.
async function mayReadForm(req, row) {
  if (await seesAllForms(req)) return true;
  return ownerIdOf(row) === req.user.id;
}

const NO_READ = 'Your role does not have the "view forms" permission';

// Resolve owner ids → display names in one query so the Forms list can show an
// Owner column without an N+1. Ids come from ownerIdOf(), which only ever
// returns validated positive integers, so inlining them is safe.
async function ownerNames(rows) {
  const ids = [...new Set(rows.map(ownerIdOf).filter(Boolean))];
  if (!ids.length) return {};
  const users = await db.prepare('SELECT id, name FROM users WHERE id IN (' + ids.join(',') + ')').all();
  const out = {};
  for (const u of users) out[u.id] = u.name;
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
// PUBLIC — no authentication. Declared BEFORE router.use(authenticate) below.
// ═══════════════════════════════════════════════════════════════════════════

// What the walk-in's browser renders. Draft forms 404 on purpose: a QR printed
// from a draft must fail loudly at the desk rather than quietly collect answers
// into a form nobody has finished designing.
router.get('/public/:slug', async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM forms WHERE slug=?').get(req.params.slug);
    if (!row || row.status !== 'published') {
      return res.status(404).json({ error: 'This form is not available.' });
    }
    const f = shapeForm(row);
    res.json({
      title: f.title,
      description: f.description,
      // Strip the lead mapping — it is internal routing, not something the
      // public page needs in order to draw an input.
      fields: f.fields.map(x => ({
        id: x.id, type: x.type, label: x.label, placeholder: x.placeholder,
        help: x.help, required: x.required, options: x.options, value: x.value,
      })),
      thank_you: f.settings.thank_you,
      redirect_url: f.settings.redirect_url,
      submit_label: f.settings.submit_label,
    });
  } catch (e) {
    console.error('[FORMS public get]', e.message);
    res.status(500).json({ error: 'Could not load this form. Please try again.' });
  }
});

// Accept a submission.
router.post('/public/:slug', async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM forms WHERE slug=?').get(req.params.slug);
    if (!row || row.status !== 'published') {
      return res.status(404).json({ error: 'This form is no longer accepting responses.' });
    }
    const form = shapeForm(row);
    const answers = (req.body && typeof req.body.answers === 'object') ? req.body.answers : {};

    // Validate + snapshot in one pass.
    const stored = [];
    for (const f of form.fields) {
      if (NON_INPUT.has(f.type)) continue;
      let v = f.type === 'hidden' ? f.value : answers[f.id];
      if (Array.isArray(v)) v = v.map(x => String(x).trim()).filter(Boolean).join(', ');
      else if (v === true) v = 'Yes';
      else if (v === false || v === undefined || v === null) v = '';
      else v = String(v).trim();
      v = v.slice(0, 2000);
      if (f.required && !v) {
        return res.status(400).json({ error: 'Please fill in "' + f.label + '".' });
      }
      stored.push({ id: f.id, label: f.label, type: f.type, value: v, map_to: f.map_to });
    }

    let leadId = null;
    if (form.settings.create_lead) {
      leadId = await createLeadFromAnswers(form, stored);
    }

    const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 60);
    const r = await db.prepare(
      'INSERT INTO form_responses (form_id, data, lead_id, source, ip, submitted_at) VALUES (?,?,?,?,?,?)'
    ).run(form.id, JSON.stringify(stored), leadId, clean(req.body && req.body.src, 20) || 'link', ip || null, nowIST());

    // Best-effort desk notification. A mail failure must never cost us the
    // response — it is already committed above.
    if (form.settings.notify_email) notifySubmission(form, stored).catch(() => {});

    res.status(201).json({
      id: r.lastInsertRowid,
      message: form.settings.thank_you,
      redirect_url: form.settings.redirect_url,
    });
  } catch (e) {
    console.error('[FORMS public submit]', e.message);
    res.status(500).json({ error: 'Something went wrong. Please try again or speak to the front desk.' });
  }
});

// Turn a submission into a leads row. Mapped answers go to their columns; every
// answer (mapped or not) is also kept in custom_data so nothing the person typed
// is lost. Notes deliberately receives ONLY a field mapped to it — dumping the
// whole form there duplicated the mapped columns and buried counsellors' notes.
async function createLeadFromAnswers(form, stored) {
  const lead = {};
  const custom = {};
  for (const a of stored) {
    if (!a.value) continue;
    custom[a.id] = a.value;
    if (a.map_to && !lead[a.map_to]) lead[a.map_to] = a.value.slice(0, a.map_to === 'notes' ? 4000 : 300);
  }
  // A lead with no name is useless in the pipeline; fall back to the phone or
  // email rather than dropping the submission on the floor.
  const name = lead.name || lead.phone || lead.email;
  if (!name) return null;

  // Route the enquiry to the form's owner. Re-checked against users on every
  // submission rather than trusted from the stored settings, so a deactivated
  // or deleted account degrades to "unassigned" instead of writing a dangling
  // assigned_to — or worse, failing the submission while a walk-in waits at the
  // desk.
  let owner = null;
  const ownerId = form.settings.owner_id;
  if (ownerId) {
    const u = await db.prepare("SELECT id FROM users WHERE id=? AND COALESCE(status,'active')='active'").get(ownerId);
    if (u) owner = u.id;
  }

  const notes = lead.notes || null;
  const r = await db.prepare(
    `INSERT INTO leads (name,phone,email,whatsapp,course_interest,source,stage,assigned_to,notes,last_contact,
                        city_district,highest_qualification,referred_by,training_centre,custom_data,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`
  ).run(
    name.slice(0, 120), lead.phone || null, lead.email || null, lead.whatsapp || lead.phone || null,
    lead.course_interest || null, form.settings.lead_source, 'enquiry', owner, notes, todayIST(),
    lead.city_district || null, lead.highest_qualification || null, lead.referred_by || null,
    lead.training_centre || null, JSON.stringify(custom)
  );
  return r.lastInsertRowid;
}

// Optional "a form just came in" email. Loaded lazily and wrapped, because the
// mailer is configured per-deployment and may be absent.
async function notifySubmission(form, stored) {
  let sendEmail;
  try { ({ sendEmail } = require('../notifications')); } catch (e) { return; }
  if (typeof sendEmail !== 'function') return;
  const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = '<p>New response to <strong>' + esc(form.title) + '</strong>:</p><ul>'
    + stored.filter(a => a.value)
        .map(a => '<li><strong>' + esc(a.label) + ':</strong> ' + esc(a.value) + '</li>').join('')
    + '</ul>';
  await sendEmail(form.settings.notify_email, 'New form response: ' + form.title, body);
}

// ═══════════════════════════════════════════════════════════════════════════
// STAFF — everything below requires a login.
// ═══════════════════════════════════════════════════════════════════════════
router.use(authenticate);

// List forms with their response counts (what the Forms screen shows).
//
// No requirePerm() guard: a user who owns a form but has no view_forms tick must
// still get that one form back (see the ownership block above), so the filtering
// happens per-row below. A user with neither still gets the same 403 they got
// before. Filtering in JS rather than SQL because `settings` is a TEXT column of
// JSON, and the table holds a handful of rows.
router.get('/', async (req, res) => {
  try {
    const rows = await db.prepare(
      `SELECT f.*, (SELECT COUNT(*) FROM form_responses r WHERE r.form_id = f.id) AS response_count
         FROM forms f ORDER BY f.id DESC`
    ).all();
    const all = await seesAllForms(req);
    const visible = all ? rows : rows.filter(r => ownerIdOf(r) === req.user.id);
    if (!all && !visible.length) return res.status(403).json({ error: NO_READ });
    const names = await ownerNames(visible);
    const editable = req.user.role === 'admin';
    res.json(visible.map(r => shapeForm(r, {
      response_count: Number(r.response_count) || 0,
      owner_name: names[ownerIdOf(r)] || null,
      can_edit: editable,
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM forms WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Form not found' });
    if (!(await mayReadForm(req, row))) return res.status(403).json({ error: NO_READ });
    const names = await ownerNames([row]);
    res.json(shapeForm(row, {
      owner_name: names[ownerIdOf(row)] || null,
      can_edit: req.user.role === 'admin',
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Building a form is ADMIN (CEO) ONLY — create, save, publish and delete alike.
// See the ownership block above for why this is requireRole and not the
// create_forms/edit_forms/delete_forms matrix keys.
router.post('/', requireRole('admin'), async (req, res) => {
  try {
    const title = clean(req.body && req.body.title, 200) || 'Untitled form';
    const slug = await makeSlug(title);
    const fields = normalizeFields(req.body && req.body.fields);
    const settings = normalizeSettings(req.body && req.body.settings);
    const r = await db.prepare(
      `INSERT INTO forms (slug,title,description,fields,settings,status,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(slug, title, clean(req.body && req.body.description, 1000), JSON.stringify(fields),
          JSON.stringify(settings), 'draft', req.user.id, nowIST(), nowIST());
    const row = await db.prepare('SELECT * FROM forms WHERE id=?').get(r.lastInsertRowid);
    res.status(201).json(shapeForm(row, { response_count: 0 }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Save the builder's state. `status` is accepted here so Publish/Unpublish is a
// plain save rather than a separate round-trip that could disagree with it.
router.put('/:id', requireRole('admin'), async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM forms WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Form not found' });

    const title = clean(req.body && req.body.title, 200) || row.title;
    const fields = normalizeFields(req.body && req.body.fields);
    const settings = normalizeSettings(req.body && req.body.settings);
    const status = ['draft', 'published', 'closed'].includes(req.body && req.body.status)
      ? req.body.status : row.status;

    // A published form must be able to collect something.
    if (status === 'published' && !fields.some(f => !NON_INPUT.has(f.type))) {
      return res.status(400).json({ error: 'Add at least one field before publishing.' });
    }
    // Stamp the first publish only, so "live since" stays truthful across edits.
    const publishedAt = (status === 'published' && !row.published_at) ? nowIST() : row.published_at;

    await db.prepare(
      `UPDATE forms SET title=?, description=?, fields=?, settings=?, status=?, published_at=?, updated_at=? WHERE id=?`
    ).run(title, clean(req.body && req.body.description, 1000), JSON.stringify(fields),
          JSON.stringify(settings), status, publishedAt, nowIST(), req.params.id);

    const updated = await db.prepare('SELECT * FROM forms WHERE id=?').get(req.params.id);
    res.json(shapeForm(updated));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Responses for one form, newest first.
router.get('/:id/responses', async (req, res) => {
  try {
    const form = await db.prepare('SELECT * FROM forms WHERE id=?').get(req.params.id);
    if (!form) return res.status(404).json({ error: 'Form not found' });
    if (!(await mayReadForm(req, form))) return res.status(403).json({ error: NO_READ });
    // The lead's CURRENT owner, joined live rather than assumed from the form's
    // setting: an admin may have reassigned a single lead since it arrived, and
    // the responses table should show who holds it now.
    const rows = await db.prepare(
      `SELECT r.*, l.assigned_to AS lead_assigned_to, u.name AS lead_assigned_name
         FROM form_responses r
         LEFT JOIN leads l ON l.id = r.lead_id
         LEFT JOIN users u ON u.id = l.assigned_to
        WHERE r.form_id=? ORDER BY r.id DESC LIMIT 500`
    ).all(req.params.id);
    const names = await ownerNames([form]);
    res.json({
      form: shapeForm(form, {
        owner_name: names[ownerIdOf(form)] || null,
        can_edit: req.user.role === 'admin',
      }),
      responses: rows.map(r => ({
        id: r.id,
        data: parseJson(r.data, []),
        lead_id: r.lead_id,
        lead_owner: r.lead_assigned_name || null,
        source: r.source,
        submitted_at: r.submitted_at,
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Push a response into the Leads pipeline by hand — for forms saved with
// "create a lead automatically" switched off, or one that failed to map.
router.post('/:id/responses/:rid/convert', requirePerm('create_leads'), async (req, res) => {
  try {
    const form = await db.prepare('SELECT * FROM forms WHERE id=?').get(req.params.id);
    if (!form) return res.status(404).json({ error: 'Form not found' });
    const resp = await db.prepare('SELECT * FROM form_responses WHERE id=? AND form_id=?')
      .get(req.params.rid, req.params.id);
    if (!resp) return res.status(404).json({ error: 'Response not found' });
    if (resp.lead_id) return res.status(400).json({ error: 'This response is already a lead.' });

    const leadId = await createLeadFromAnswers(shapeForm(form), parseJson(resp.data, []));
    if (!leadId) return res.status(400).json({ error: 'This response has no name, phone or email to create a lead from.' });
    await db.prepare('UPDATE form_responses SET lead_id=? WHERE id=?').run(leadId, resp.id);
    res.json({ lead_id: leadId, message: 'Lead created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Deleting a form takes its responses with it. The leads it already created are
// untouched — they are the point of the exercise and live on their own.
router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    await db.prepare('DELETE FROM form_responses WHERE form_id=?').run(req.params.id);
    const r = await db.prepare('DELETE FROM forms WHERE id=?').run(req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Form not found' });
    res.json({ message: 'Form deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

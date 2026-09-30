// Lead report builder.
//
// Backs the "Create Report" flow on Leads & Enquiries: pick an owner and a
// primary module, choose columns, add filters, then run / save / export.
//
// Two rules hold everywhere in this file:
//   1. Nothing the caller sends is ever interpolated into SQL. Column and
//      filter keys are looked up in FIELDS and only the stored `sql` fragment
//      is emitted; every value goes through a `?` placeholder.
//   2. Every query ANDs leadScopeSQL() from routes/leads.js, so a report can
//      never show a lead its author cannot already see on the Leads list.
//      Picking an owner narrows that scope — it never widens it.
const express = require('express');
const { db } = require('../database');
const { authenticate } = require('../middleware/auth');
const { centerScopeIds } = require('../middleware/center-scope');
const { leadScopeSQL, seesAllLeads } = require('./leads');
const { CLOSED_STAGES_SQL } = require('../lib/lead-stages');
const router = express.Router();
router.use(authenticate);

// ── reportable fields ────────────────────────────────────────────────────────
// `sql` is the expression selected/filtered on, against `leads l LEFT JOIN
// users u`. Only columns that actually exist on this schema are listed; the
// reference CRM's Lead Score / College Name / Semester / Batch Code have no
// equivalent here and are deliberately absent rather than faked as empty.
const STAGES = [
  { value: 'enquiry',   label: 'Enquiry' },
  { value: 'lead',      label: 'Lead' },
  { value: 'hot-lead',  label: 'Hot Lead' },
  { value: 'converted', label: 'Converted' },
  { value: 'not-interested', label: 'Not Interested' },
];
const SOURCES = ['walk-in', 'google', 'instagram', 'facebook', 'reference', 'website', 'other'];

const FIELDS = [
  { key: 'first_name',            label: 'First Name',            type: 'text',     sql: 'l.first_name' },
  { key: 'last_name',             label: 'Last Name',             type: 'text',     sql: 'l.last_name' },
  { key: 'name',                  label: 'Full Name',             type: 'text',     sql: 'l.name' },
  { key: 'email',                 label: 'Email',                 type: 'text',     sql: 'l.email' },
  { key: 'phone',                 label: 'Mobile',                type: 'text',     sql: 'l.phone' },
  { key: 'whatsapp',              label: 'WhatsApp',              type: 'text',     sql: 'l.whatsapp' },
  { key: 'stage',                 label: 'Lead Status',           type: 'picklist', sql: 'l.stage', options: STAGES },
  { key: 'source',                label: 'Lead Source',           type: 'picklist', sql: 'l.source', options: SOURCES.map(s => ({ value: s, label: s })) },
  { key: 'assigned_name',         label: 'Lead Owner',            type: 'text',     sql: 'u.name' },
  { key: 'course_interest',       label: 'Course Interested',     type: 'text',     sql: 'l.course_interest' },
  { key: 'highest_qualification', label: 'Highest Qualification', type: 'text',     sql: 'l.highest_qualification' },
  { key: 'city_district',         label: 'City / District',       type: 'text',     sql: 'l.city_district' },
  { key: 'training_centre',       label: 'Training Centre',       type: 'text',     sql: 'l.training_centre' },
  { key: 'salutation',            label: 'Salutation',            type: 'text',     sql: 'l.salutation' },
  { key: 'referred_by',           label: 'Referred By',           type: 'text',     sql: 'l.referred_by' },
  { key: 'notes',                 label: 'Notes',                 type: 'text',     sql: 'l.notes' },
  { key: 'created_at',            label: 'Created Date',          type: 'date',     sql: 'l.created_at' },
  { key: 'updated_at',            label: 'Last Updated',          type: 'date',     sql: 'l.updated_at' },
  { key: 'last_contact',          label: 'Last Contact',          type: 'date',     sql: 'l.last_contact' },
  { key: 'next_contact',          label: 'Next Follow-up',        type: 'date',     sql: 'l.next_contact' },
];
const FIELD_BY_KEY = FIELDS.reduce((m, f) => (m[f.key] = f, m), {});

// Date fields the start/end range may be measured against. The range applies to
// whichever one the user picks — there is no single "the" report date here.
const DATE_FIELDS = FIELDS.filter(f => f.type === 'date').map(f => f.key);

// Primary modules. In this ERP every one of these is a view over `leads`, the
// same way Leads / Junk Leads / Follow Up are lead views in the reference CRM.
const MODULES = [
  { key: 'leads',     label: 'Leads',         where: null },
  { key: 'enquiries', label: 'Enquiries',     where: "l.stage='enquiry'" },
  { key: 'hot',       label: 'Hot Leads',     where: "l.stage='hot-lead'" },
  { key: 'converted', label: 'Converted',     where: "l.stage='converted'" },
  // Same rule as the Leads screen's Follow-up Due tab, limited to due or overdue: an open
  // lead whose next follow-up date has arrived. Closed leads are finished, never "due".
  { key: 'followup',  label: 'Follow-up Due', where: `l.stage NOT IN (${CLOSED_STAGES_SQL}) AND l.next_contact IS NOT NULL AND l.next_contact <> '' AND LEFT(l.next_contact,10) <= to_char(now(),'YYYY-MM-DD')` },
];
const MODULE_BY_KEY = MODULES.reduce((m, x) => (m[x.key] = x, m), {});

const DEFAULT_COLUMNS = ['first_name', 'last_name', 'email', 'phone', 'whatsapp'];
const PREVIEW_LIMIT = 10;
const RUN_LIMIT = 5000;   // a report is for reading, not for dumping the table

// ── custom fields ────────────────────────────────────────────────────────────
// Custom field values live in the `leads.custom_data` JSON blob, not in their
// own columns, so they cannot be selected directly. When one is asked for we
// select custom_data once and pick the keys out in JS.
async function customFields() {
  try {
    const rows = await db.prepare(
      'SELECT field_key, label FROM lead_custom_fields WHERE active IS NOT FALSE ORDER BY sort_order ASC, id ASC'
    ).all();
    return (rows || []).map(r => ({ key: 'cf_' + r.field_key, label: r.label, type: 'text', custom: r.field_key }));
  } catch (e) { return []; }
}

// ── filter operators ─────────────────────────────────────────────────────────
// Same vocabulary as the "Filter By Fields" panel on the Leads list, so the
// two filter UIs behave identically.
function filterClause(field, op, value, value2) {
  const col = field.sql;
  const isDate = field.type === 'date';
  // TEXT date columns hold 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MI:SS'; compare the
  // date part only so a timestamped row still matches its own day.
  const d = isDate ? `LEFT(${col},10)` : col;
  switch (op) {
    case 'is':               return isDate ? { sql: `${d}=?`, params: [value] } : { sql: `LOWER(COALESCE(${col},''))=LOWER(?)`, params: [value] };
    case 'is_not':           return { sql: `LOWER(COALESCE(${col},'')) <> LOWER(?)`, params: [value] };
    case 'contains':         return { sql: `${col} ILIKE ?`, params: ['%' + value + '%'] };
    case 'not_contains':     return { sql: `COALESCE(${col},'') NOT ILIKE ?`, params: ['%' + value + '%'] };
    case 'starts_with':      return { sql: `${col} ILIKE ?`, params: [value + '%'] };
    case 'before':           return { sql: `${d} <> '' AND ${d} < ?`, params: [value] };
    case 'after':            return { sql: `${d} <> '' AND ${d} > ?`, params: [value] };
    case 'between':          return { sql: `${d} <> '' AND ${d} >= ? AND ${d} <= ?`, params: [value, value2] };
    case 'is_empty':         return { sql: `(${col} IS NULL OR ${col}='')`, params: [] };
    case 'is_not_empty':     return { sql: `(${col} IS NOT NULL AND ${col} <> '')`, params: [] };
    default:                 return null;
  }
}
const VALUELESS_OPS = ['is_empty', 'is_not_empty'];

// ── spec normalisation ───────────────────────────────────────────────────────
// A report spec arrives either from the builder UI or out of a saved row. Both
// go through this, so a saved report can never smuggle in a key that was valid
// when it was saved but has since been removed from FIELDS.
function normaliseSpec(raw, cfKeys) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const known = k => !!FIELD_BY_KEY[k] || cfKeys.has(k);

  const columns = (Array.isArray(s.columns) ? s.columns : []).filter(known);
  const owners = (Array.isArray(s.owners) ? s.owners : [])
    .map(o => (o === 'unassigned' ? 'unassigned' : Number(o)))
    .filter(o => o === 'unassigned' || Number.isInteger(o));

  const filters = (Array.isArray(s.filters) ? s.filters : []).filter(f => {
    if (!f || !FIELD_BY_KEY[f.field]) return false;           // custom fields are not filterable yet
    if (VALUELESS_OPS.includes(f.op)) return true;
    if (f.op === 'between') return f.value != null && f.value !== '' && f.value2 != null && f.value2 !== '';
    return f.value != null && f.value !== '';
  });

  return {
    module:     MODULE_BY_KEY[s.module] ? s.module : 'leads',
    owners,
    columns:    columns.length ? columns : DEFAULT_COLUMNS.slice(),
    date_field: DATE_FIELDS.includes(s.date_field) ? s.date_field : 'created_at',
    date_from:  /^\d{4}-\d{2}-\d{2}$/.test(s.date_from || '') ? s.date_from : null,
    date_to:    /^\d{4}-\d{2}-\d{2}$/.test(s.date_to   || '') ? s.date_to   : null,
    group_by:   FIELD_BY_KEY[s.group_by] ? s.group_by : null,
    filters:    filters.map(f => ({ field: f.field, op: f.op, value: f.value, value2: f.value2 })),
  };
}

// ── the query ────────────────────────────────────────────────────────────────
async function buildQuery(req, spec, cfByKey) {
  const where = ['1=1'];
  const params = [];

  const scope = await leadScopeSQL(req, 'l');
  if (scope) { where.push(scope.sql); params.push(...scope.params); }

  const mod = MODULE_BY_KEY[spec.module];
  if (mod && mod.where) where.push(mod.where);

  if (spec.owners.length) {
    const ids = spec.owners.filter(o => o !== 'unassigned');
    const parts = [];
    if (ids.length) { parts.push(`l.assigned_to IN (${ids.map(() => '?').join(',')})`); params.push(...ids); }
    if (spec.owners.includes('unassigned')) parts.push('l.assigned_to IS NULL');
    where.push('(' + parts.join(' OR ') + ')');
  }

  if (spec.date_from || spec.date_to) {
    const col = `LEFT(${FIELD_BY_KEY[spec.date_field].sql},10)`;
    where.push(`${FIELD_BY_KEY[spec.date_field].sql} IS NOT NULL AND ${FIELD_BY_KEY[spec.date_field].sql} <> ''`);
    if (spec.date_from) { where.push(`${col} >= ?`); params.push(spec.date_from); }
    if (spec.date_to)   { where.push(`${col} <= ?`); params.push(spec.date_to); }
  }

  for (const f of spec.filters) {
    const c = filterClause(FIELD_BY_KEY[f.field], f.op, f.value, f.value2);
    if (c) { where.push(c.sql); params.push(...c.params); }
  }

  // SELECT list: one aliased expression per chosen column, plus custom_data
  // once if any custom field was picked.
  const select = [];
  let needCustom = false;
  for (const key of spec.columns) {
    const f = FIELD_BY_KEY[key];
    if (f) select.push(`${f.sql} AS "${key}"`);
    else if (cfByKey[key]) needCustom = true;
  }
  if (needCustom) select.push('l.custom_data AS "__custom_data"');
  if (!select.length) select.push('l.id AS "name"');
  // Grouping needs its own value even when the group field is not a column.
  if (spec.group_by && !spec.columns.includes(spec.group_by)) {
    select.push(`${FIELD_BY_KEY[spec.group_by].sql} AS "__group"`);
  }

  const from = 'FROM leads l LEFT JOIN users u ON l.assigned_to=u.id';
  const whereSql = 'WHERE ' + where.join(' AND ');
  const orderSql = spec.group_by
    ? `ORDER BY ${FIELD_BY_KEY[spec.group_by].sql} ASC NULLS LAST, l.created_at DESC`
    : 'ORDER BY l.created_at DESC';

  return {
    rowsSql:  `SELECT ${select.join(', ')} ${from} ${whereSql} ${orderSql}`,
    countSql: `SELECT COUNT(*) AS c ${from} ${whereSql}`,
    params,
  };
}

// Column headers for whatever the spec asked for, in the order it asked.
function columnDefs(spec, cfByKey) {
  return spec.columns.map(k => {
    const f = FIELD_BY_KEY[k] || cfByKey[k];
    return { key: k, label: f ? f.label : k, type: (f && f.type) || 'text' };
  });
}

// Flatten custom_data into the row under the cf_* keys the UI asked for.
function expandCustom(rows, spec, cfByKey) {
  const wanted = spec.columns.filter(k => cfByKey[k]);
  if (!wanted.length) return rows;
  return rows.map(r => {
    let blob = {};
    try { blob = r.__custom_data ? JSON.parse(r.__custom_data) : {}; } catch (e) { blob = {}; }
    const out = Object.assign({}, r);
    delete out.__custom_data;
    for (const k of wanted) {
      const v = blob[cfByKey[k].custom];
      out[k] = (v == null) ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    return out;
  });
}

// ── GET /lead-reports/meta ───────────────────────────────────────────────────
// Everything the builder needs to render itself: the owners this caller may
// report on, the primary modules, the field list, and the filter vocabulary.
router.get('/meta', async (req, res) => {
  try {
    const cf = await customFields();

    // Owner list. This only shapes the dropdown — leadScopeSQL still governs
    // the data, so a stale or over-broad pick cannot leak anything.
    let owners;
    if (seesAllLeads(req)) {
      owners = await db.prepare(
        "SELECT id, name, role FROM users WHERE role NOT IN ('student','parent') ORDER BY name ASC"
      ).all();
    } else if (req.user.role === 'center_manager' || req.user.role === 'regional_manager') {
      const ids = ((await centerScopeIds(req.user)) || []).map(Number).filter(Number.isInteger);
      owners = ids.length
        ? await db.prepare(
            `SELECT id, name, role FROM users WHERE role NOT IN ('student','parent')
               AND (id=? OR center_id IN (${ids.join(',')})
                    OR id IN (SELECT user_id FROM user_centers WHERE center_id IN (${ids.join(',')})))
             ORDER BY name ASC`
          ).all(req.user.id)
        : await db.prepare("SELECT id, name, role FROM users WHERE role NOT IN ('student','parent') ORDER BY name ASC").all();
    } else {
      owners = await db.prepare('SELECT id, name, role FROM users WHERE id=?').all(req.user.id);
    }

    res.json({
      owners: owners || [],
      modules: MODULES.map(m => ({ key: m.key, label: m.label })),
      fields: FIELDS.map(f => ({ key: f.key, label: f.label, type: f.type, options: f.options || null }))
        .concat(cf.map(f => ({ key: f.key, label: f.label, type: 'text', options: null, custom: true }))),
      date_fields: DATE_FIELDS.map(k => ({ key: k, label: FIELD_BY_KEY[k].label })),
      default_columns: DEFAULT_COLUMNS,
      preview_limit: PREVIEW_LIMIT,
      // Only fields with a real column are filterable; custom fields live in a
      // JSON blob and are not indexed, so they are readable but not queryable.
      filterable: FIELDS.map(f => f.key),
      ops: {
        text:     [['is','is'],['is_not','is not'],['contains','contains'],['not_contains','does not contain'],['starts_with','starts with'],['is_empty','is empty'],['is_not_empty','is not empty']],
        picklist: [['is','is'],['is_not','is not'],['is_empty','is empty'],['is_not_empty','is not empty']],
        date:     [['is','is'],['before','before'],['after','after'],['between','between'],['is_empty','is empty'],['is_not_empty','is not empty']],
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /lead-reports/run ───────────────────────────────────────────────────
// Runs a spec without saving it. `preview:true` caps the result at 10 rows and
// skips the count, which is what the builder's live preview uses.
router.post('/run', async (req, res) => {
  try {
    const cf = await customFields();
    const cfByKey = cf.reduce((m, f) => (m[f.key] = f, m), {});
    const spec = normaliseSpec(req.body && req.body.spec, new Set(Object.keys(cfByKey)));
    const preview = !!(req.body && req.body.preview);

    const q = await buildQuery(req, spec, cfByKey);
    const limit = preview ? PREVIEW_LIMIT : RUN_LIMIT;
    let rows = await db.prepare(q.rowsSql + ` LIMIT ${limit}`).all(...q.params);
    rows = expandCustom(rows || [], spec, cfByKey);

    const total = preview
      ? null
      : Number((await db.prepare(q.countSql).get(...q.params)).c) || 0;

    res.json({
      spec,
      columns: columnDefs(spec, cfByKey),
      rows,
      total,
      returned: rows.length,
      truncated: !preview && total != null && total > RUN_LIMIT,
      limit,
      owner_label: await ownerLabel(spec),
      group_by: spec.group_by,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// "Owned by …" — the subtitle shown above the results. Named for one or two
// owners, counted beyond that, so the header stays one line.
async function ownerLabel(spec) {
  if (!spec.owners.length) return 'All owners you can see';
  const ids = spec.owners.filter(o => o !== 'unassigned');
  const hasUnassigned = spec.owners.includes('unassigned');
  let names = [];
  if (ids.length) {
    const rows = await db.prepare(`SELECT name FROM users WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
    names = (rows || []).map(r => r.name).filter(Boolean);
  }
  if (hasUnassigned) names.push('Unassigned');
  if (!names.length) return 'All owners you can see';
  if (names.length <= 2) return names.join(' and ');
  return names.length + ' owners';
}

// ── saved reports ────────────────────────────────────────────────────────────
function canEdit(req, row) {
  return req.user.role === 'admin' || String(row.created_by) === String(req.user.id);
}
function shapeReport(row, req) {
  let spec = {};
  try { spec = JSON.parse(row.spec || '{}'); } catch (e) { spec = {}; }
  return {
    id: row.id, name: row.name, description: row.description || '',
    shared: row.shared === true, spec,
    created_by: row.created_by, owner_name: row.owner_name || null,
    // The server owns this decision, so the UI can hide Edit/Share/Delete on a
    // report someone else shared instead of offering buttons that 403.
    can_edit: canEdit(req, row),
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

// List the caller's own reports plus anything shared with the team.
router.get('/', async (req, res) => {
  try {
    const rows = await db.prepare(
      `SELECT r.*, u.name AS owner_name FROM lead_reports r LEFT JOIN users u ON r.created_by=u.id
        WHERE r.created_by=? OR r.shared IS TRUE ORDER BY r.updated_at DESC, r.id DESC`
    ).all(req.user.id);
    res.json((rows || []).map(r => shapeReport(r, req)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', async (req, res) => {
  try {
    const { name, description, shared } = req.body || {};
    const nm = String(name || '').trim();
    if (!nm) return res.status(400).json({ error: 'Report name is required' });
    const cf = await customFields();
    const spec = normaliseSpec(req.body && req.body.spec, new Set(cf.map(f => f.key)));
    const r = await db.prepare(
      'INSERT INTO lead_reports (name,description,spec,shared,created_by) VALUES (?,?,?,?,?)'
    ).run(nm, String(description || '').trim() || null, JSON.stringify(spec), !!shared, req.user.id);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Report saved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const row = await db.prepare(
      'SELECT r.*, u.name AS owner_name FROM lead_reports r LEFT JOIN users u ON r.created_by=u.id WHERE r.id=?'
    ).get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Report not found' });
    if (!canEdit(req, row) && row.shared !== true) return res.status(403).json({ error: 'Not your report' });
    res.json(shapeReport(row, req));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id', async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM lead_reports WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Report not found' });
    if (!canEdit(req, row)) return res.status(403).json({ error: 'Only the report owner can change it' });

    const { name, description, shared } = req.body || {};
    let specJson = null;
    if (req.body && req.body.spec !== undefined) {
      const cf = await customFields();
      specJson = JSON.stringify(normaliseSpec(req.body.spec, new Set(cf.map(f => f.key))));
    }
    await db.prepare(
      `UPDATE lead_reports SET name=COALESCE(?,name), description=COALESCE(?,description),
         spec=COALESCE(?,spec), shared=COALESCE(?,shared),
         updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
    ).run(
      name === undefined ? null : String(name).trim() || null,
      description === undefined ? null : String(description).trim(),
      specJson,
      shared === undefined ? null : !!shared,
      req.params.id
    );
    res.json({ message: 'Report updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Clone — a copy owned by whoever clicked it, never shared, so edits to the
// copy cannot surprise the original's author.
router.post('/:id/clone', async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM lead_reports WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Report not found' });
    if (!canEdit(req, row) && row.shared !== true) return res.status(403).json({ error: 'Not your report' });
    const r = await db.prepare(
      'INSERT INTO lead_reports (name,description,spec,shared,created_by) VALUES (?,?,?,?,?)'
    ).run(row.name + ' (copy)', row.description, row.spec, false, req.user.id);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Report cloned' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', async (req, res) => {
  try {
    const row = await db.prepare('SELECT * FROM lead_reports WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Report not found' });
    if (!canEdit(req, row)) return res.status(403).json({ error: 'Only the report owner can delete it' });
    await db.prepare('DELETE FROM lead_reports WHERE id=?').run(req.params.id);
    res.json({ message: 'Report deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

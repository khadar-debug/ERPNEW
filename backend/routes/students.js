const express = require('express');
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm, can, checkFieldEdits } = require('../middleware/perm');
const { trainerScope, inClause } = require('../middleware/trainer-scope');
const { centerScopeIds } = require('../middleware/center-scope');
const { getRoleSettings, createApprovalRequest } = require('../middleware/role-settings');
const { getAttendanceStats } = require('../lib/attendance-stats');
const pdfDocs = require('../pdf-docs');
const notify = require('../notifications');
const fs = require('fs');
const path = require('path');
const router = express.Router();
router.use(authenticate);

// ── Student documents (stored in the shared user_documents table, keyed by the
// student's user_id — so an admin upload also shows up in the student's own
// "My Documents" profile). Mirrors the /auth/me/documents storage exactly. ──
let _multer;
try { _multer = require('multer'); } catch (e) {}
const _memUpload = _multer ? _multer({ storage: _multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } }) : null;
const _docMw = _memUpload ? _memUpload.single('document') : (req, res, next) => next();
const DOC_DIR = path.join(__dirname, '..', 'uploads', 'private', 'user-docs');
try { fs.mkdirSync(DOC_DIR, { recursive: true }); } catch (e) {}
async function _ensureDocTable() {
  await db.exec(`CREATE TABLE IF NOT EXISTS user_documents (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    file_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    uploaded_at TEXT
  )`);
}
// Notes are stored per PERSON (user_id) so they follow a student across all of
// their course records and show up in both the Students and Admissions views.
async function _ensureNotesTable() {
  await db.exec(`CREATE TABLE IF NOT EXISTS student_notes (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    note TEXT NOT NULL,
    author_id INTEGER,
    author_name TEXT,
    created_at TEXT
  )`);
}

function validate(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) { res.status(400).json({ error: errors.array()[0].msg }); return false; }
  return true;
}

// Gmail (and googlemail.com) treat one mailbox as many spellings: dots in the
// local part are ignored and anything after a "+" is a subaddress. So
// vishal.ds@gmail.com, vishalds@gmail.com and vishalds+erp@gmail.com are all the
// SAME person. Returns the dot/+tag-stripped spelling, or null for non-Gmail.
function gmailCanonicalLocal(addr) {
  const m = String(addr || '').trim().toLowerCase().match(/^([^@\s]+)@(gmail\.com|googlemail\.com)$/);
  if (!m) return null;
  const local = m[1].split('+')[0].replace(/\./g, '');
  return local || null;
}

// Finds the users row for an email address when deciding whether this admission
// belongs to a RETURNING student. Two passes:
//   1. exact address, case-insensitively (Postgres "=" is case-sensitive)
//   2. Gmail-canonical, which also catches records saved before the sanitiser
//      above was fixed (those were stored with their dots already stripped)
// Oldest matching account wins, so a person always converges on their first
// record rather than ping-ponging between duplicates.
// Returns the row ({ id }) or undefined — same shape the caller had before.
async function findUserByEmail(addr) {
  const email = String(addr || '').trim();
  if (!email) return undefined;
  const exact = await db.prepare('SELECT id FROM users WHERE LOWER(email)=LOWER(?) ORDER BY id ASC LIMIT 1').get(email);
  if (exact) return exact;
  const canon = gmailCanonicalLocal(email);
  if (!canon) return undefined;
  return await db.prepare(
    `SELECT id FROM users
      WHERE SPLIT_PART(LOWER(email),'@',2) IN ('gmail.com','googlemail.com')
        AND REPLACE(SPLIT_PART(SPLIT_PART(LOWER(email),'@',1),'+',1),'.','') = ?
      ORDER BY id ASC LIMIT 1`
  ).get(canon);
}

// Auto-incrementing invoice number: INV-YYYY-### (mirrors fees.js receipt numbering)
async function nextInvoiceNumber() {
  const year = new Date().getFullYear();
  const last = await db.prepare("SELECT invoice_number FROM invoices WHERE invoice_number LIKE ? ORDER BY invoice_number DESC LIMIT 1").get(`INV-${year}-%`);
  const seq = last ? parseInt(last.invoice_number.split('-')[2]) + 1 : 1;
  return `INV-${year}-${String(seq).padStart(3, '0')}`;
}

// Authoritative fee math (server-side): base − center discount − manual discount (+ optional GST 18%).
// The two discounts ADD together, capped so they never exceed the base fee.
async function computeFeeBreakup({ base, center_id, manual_discount, manual_discount_type, gst_applied }) {
  base = Number(base) || 0;
  let centerDisc = 0;
  if (center_id) {
    const c = await db.prepare('SELECT discount_type, discount_value FROM centers WHERE id=?').get(center_id);
    if (c && Number(c.discount_value) > 0) {
      centerDisc = c.discount_type === 'flat' ? Number(c.discount_value) : base * Number(c.discount_value) / 100;
    }
  }
  const mVal = Number(manual_discount) || 0;
  let manualDisc = manual_discount_type === 'flat' ? mVal : base * mVal / 100;
  let discTotal = centerDisc + manualDisc;
  if (discTotal > base) discTotal = base;
  const taxable = Math.max(0, base - discTotal);
  const gstApplied = gst_applied ? 1 : 0;
  const gstAmt = gstApplied ? Math.round(taxable * 0.18) : 0;
  const total = Math.round(taxable + gstAmt);
  return {
    base: Math.round(base),
    centerDisc: Math.round(centerDisc),
    manualDisc: Math.round(manualDisc),
    discTotal: Math.round(discTotal),
    taxable: Math.round(taxable),
    gstApplied, gstAmt, total
  };
}

async function getAttPct(studentId, batchId) {
  const total = await db.prepare('SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=?').get(batchId);
  const t = total ? Number(total.cnt) : 0;
  // sessions_done here means "sessions actually held so far" (date <= today), not sessions a
  // trainer happened to flag 'completed' — that flag drifts out of sync with real check-ins
  // (QR self-check-in never touches it), which is how attendance% could exceed 100% before.
  const stats = await getAttendanceStats(studentId, batchId);
  return {
    sessions_total: t, sessions_done: stats.sessions_occurred, sessions_present: stats.sessions_present,
    sessions_absent: stats.sessions_absent, attendance_pct: stats.present_pct, absent_pct: stats.absent_pct,
  };
}

router.get('/', async (req, res) => {
  try {
    let rows;
    if (req.user.role === 'student') {
      rows = await db.prepare(`SELECT s.*, u.name, u.email as user_email, b.name as batch_name, c.name as course_name
        FROM students s JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id LEFT JOIN courses c ON b.course_id=c.id
        WHERE u.email=?`).all(req.user.email);
    } else {
      const { batch_id, status } = req.query;
      let q = `SELECT s.*, u.name, u.email as user_email, b.name as batch_name, c.name as course_name,
        ctr.name as center_name
        FROM students s JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id
        LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN centers ctr ON s.center_id=ctr.id
        WHERE 1=1`;
      const params = [];
      if (batch_id) { q += ' AND s.batch_id=?'; params.push(batch_id); }
      if (status)   { q += ' AND s.status=?';   params.push(status); }
      if (req.user.role === 'trainer') {
        const scope = await trainerScope(req.user.id);
        q += ' AND s.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
      }
      const centerIds = await centerScopeIds(req.user);
      if (centerIds) { q += ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
      q += ' ORDER BY u.name';
      rows = await db.prepare(q).all(...params);
    }
    const result = [];
    for (const s of rows) result.push({ ...s, ...(await getAttPct(s.id, s.batch_id)) });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const s = await db.prepare(`SELECT s.*, u.name, u.email as user_email, b.name as batch_name, c.name as course_name, ctr.name as center_name
      FROM students s JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN centers ctr ON s.center_id=ctr.id WHERE s.id=?`).get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Student not found' });
    const installments = await db.prepare('SELECT * FROM installments WHERE student_id=? ORDER BY installment_number').all(s.id);
    const attendance = await db.prepare(`SELECT a.*, sess.date, sess.session_number,
      COALESCE(sess.topic_covered, sess.planned_topic) as topic_covered FROM attendance a
      JOIN sessions sess ON a.session_id=sess.id WHERE a.student_id=? ORDER BY sess.date DESC LIMIT 10`).all(s.id);
    let invoices = [];
    try {
      invoices = await db.prepare(
        'SELECT id, revision, invoice_number, invoice_date, total, course_name, course_items, is_cancelled, cancelled_reason, cancelled_at, cancels_invoice_id FROM invoices WHERE student_id=? ORDER BY id DESC'
      ).all(s.id);
    } catch (e) { invoices = []; }
    // Real enrolled course comes from the admission invoice (the batch is not a
    // reliable course indicator). Fall back to the batch's course name.
    let enrolled_course = s.course_name || null;
    if (invoices.length && invoices[0].course_name) enrolled_course = invoices[0].course_name;
    res.json({ ...s, ...(await getAttPct(s.id, s.batch_id)), installments, invoices, recent_attendance: attendance, enrolled_course });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Admission save. Normally gated by "Edit Student Records" (edit_records), but
// admissions are converted from enquiries, so we ALSO allow anyone whose role has
// BOTH "Edit" and "Update" on Leads & Enquiry (edit_leads + update_leads). Admins
// always pass. This lets counsellors/managers with enquiry edit rights admit
// students without also needing the separate student-records edit permission.
async function canSaveAdmission(req, res, next) {
  try {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (req.user.role === 'admin') return next();
    const role = req.user.role;
    const [editRecords, editLeads, updateLeads] = await Promise.all([
      can(role, 'edit_records'),
      can(role, 'edit_leads'),
      can(role, 'update_leads')
    ]);
    if (editRecords || (editLeads && updateLeads)) return next();
    return res.status(403).json({
      error: 'Your role needs either "Edit Student Records", or both "Edit" and "Update" on Leads & Enquiry, to save an admission.'
    });
  } catch (e) { return res.status(500).json({ error: e.message }); }
}

router.post('/',
  canSaveAdmission,
  body('name').trim().notEmpty().withMessage('Name is required'),
  // NOTE: gmail_remove_dots/gmail_remove_subaddress are deliberately OFF (same as
  // auth.js). With them ON, validator rewrote "vishal.ds.rymec@gmail.com" to
  // "vishaldsrymec@gmail.com" BEFORE the returning-student lookup below ran, so the
  // lookup missed and every dotted-Gmail student spawned a second users + students
  // row instead of getting a second invoice on their existing record. It also meant
  // the address we stored no longer matched what the student types at login.
  body('email').optional({ nullable: true, checkFalsy: true })
    .isEmail().normalizeEmail({ gmail_remove_dots: false, gmail_remove_subaddress: false })
    .withMessage('Invalid email format'),
  body('batch_id').optional({ nullable: true }),
  body('phone').optional({ nullable: true, checkFalsy: true }),
  body('total_fee').optional().isFloat({ min: 0 }).withMessage('Fee must be a positive number'),
  async (req, res) => {
  if (!validate(req, res)) return;
  try {
    let { name, email, phone, batch_id, batch_ids, center_id, total_fee, fee_plan, admission_date, parent_phone, address,
      base_fee, manual_discount, manual_discount_type, gst_applied, course_name, course_items, custom_installments,
      guardian_name, guardian_email } = req.body;
    // A student may join several batches at once. Normalise batch_ids to a clean list
    // and default the primary batch_id to the first when not explicitly provided.
    const batchIdList = Array.isArray(batch_ids)
      ? [...new Set(batch_ids.map(b => parseInt(b) || 0).filter(Boolean))] : [];
    if (!batch_id && batchIdList.length) batch_id = batchIdList[0];
    // Guardian email is stored in the students.parent_email column; guardian_name in students.guardian_name.
    // Accept parent_email as an alias for callers that send that key.
    guardian_email = (guardian_email || req.body.parent_email || '').trim() || null;
    guardian_name = (guardian_name || '').trim() || null;
    // Per-course breakup for the invoice's itemised charges: [{ name, fee }, ...].
    // Stored as JSON so each course shows its own fee line. Falls back gracefully
    // to the single combined course_name line when not supplied.
    let courseItemsJson = null;
    if (Array.isArray(course_items) && course_items.length) {
      const clean = course_items
        .map(it => ({ name: String(it && it.name || '').slice(0, 200), fee: Number(it && it.fee) || 0 }))
        .filter(it => it.name);
      if (clean.length) courseItemsJson = JSON.stringify(clean);
    }
    const bcrypt = require('bcryptjs');
    // Fee breakup: prefer the new base_fee; fall back to total_fee for older callers (Students module).
    const baseForCalc = (base_fee != null && base_fee !== '') ? base_fee : total_fee;
    const feeBreakup = await computeFeeBreakup({
      base: baseForCalc, center_id,
      manual_discount, manual_discount_type, gst_applied
    });
    // total_fee always holds the FINAL payable amount (after discounts + optional GST)
    total_fee = (baseForCalc != null && baseForCalc !== '') ? feeBreakup.total : total_fee;

    // ── Discount ceiling (financial control) ──────────────────────────────────
    // Only applies when an admin has set a discount_ceiling for this user's role.
    // Admins are never capped, and with no ceiling configured this block is a
    // no-op, so existing behaviour is unchanged.
    if (req.user.role !== 'admin' && feeBreakup.manualDisc > 0) {
      const rs = await getRoleSettings(req.user.role);
      const ceiling = (rs.discount_ceiling === null || rs.discount_ceiling === undefined) ? null : Number(rs.discount_ceiling);
      if (ceiling !== null && feeBreakup.manualDisc > ceiling) {
        if (rs.require_approval_discount) {
          await createApprovalRequest({
            user: req.user, type: 'discount', resource: 'students', resource_id: null,
            payload: req.body, amount: feeBreakup.manualDisc
          });
          return res.status(202).json({
            pending_approval: true,
            error: `Discount of ₹${feeBreakup.manualDisc} exceeds your limit of ₹${ceiling}. The admission has been submitted for approval instead of being created.`
          });
        }
        return res.status(403).json({
          error: `Discount of ₹${feeBreakup.manualDisc} exceeds your allowed limit of ₹${ceiling}.`
        });
      }
    }
    // Whether the admin supplied a REAL email (vs. one we auto-generate below).
    // We only send the welcome/credentials email when it's a real address.
    const realEmailProvided = !!(email && email.trim());
    // Auto-generate email from phone or name+timestamp if not provided
    if (!email) {
      const cleanPhone = (phone || '').replace(/\D/g, '');
      email = cleanPhone
        ? 'stu.' + cleanPhone + '@rooman.local'
        : 'stu.' + name.toLowerCase().replace(/[^a-z0-9]/g, '') + '.' + Date.now() + '@rooman.local';
    }
    // Reuse existing user account if email already registered
    let userId;
    const existing = await findUserByEmail(email);
    if (existing) {
      userId = existing.id;
    } else {
      const userCode = await require('../codegen').resolveCode({ table: 'users', prefix: name, provided: null, fromName: true });
      const userRes = await db.prepare("INSERT INTO users (name,email,password_hash,role,user_code) VALUES (?,?,?,'student',?)").run(
        name, email, bcrypt.hashSync('student123', 10), userCode
      );
      userId = userRes.lastInsertRowid;
    }
    // ── Prevent enrolling the SAME course twice for the SAME person ────────────
    // A student may take multiple DIFFERENT courses, but not one they already
    // hold. The true course(s) live on the admission invoice (course_items /
    // course_name), because batch_id is not a reliable course indicator here.
    if (existing) {
      const norm = x => String(x || '').trim().toLowerCase();
      const prior = await db.prepare(
        `SELECT inv.course_name, inv.course_items FROM invoices inv
         JOIN students st ON inv.student_id = st.id WHERE st.user_id = ?`
      ).all(userId);
      const enrolled = new Set();
      for (const p of prior) {
        let items = [];
        try { items = p.course_items ? (typeof p.course_items === 'string' ? JSON.parse(p.course_items) : p.course_items) : []; } catch (e) { items = []; }
        if (Array.isArray(items) && items.length) {
          items.forEach(it => { if (it && it.name) enrolled.add(norm(it.name)); });
        } else if (p.course_name) {
          String(p.course_name).split('+').forEach(n => enrolled.add(norm(n)));
        }
      }
      const incoming = [];
      if (Array.isArray(course_items) && course_items.length) {
        course_items.forEach(it => { if (it && it.name) incoming.push(String(it.name)); });
      } else if (course_name) {
        String(course_name).split('+').forEach(n => incoming.push(n));
      }
      const dupes = [...new Set(incoming.filter(n => enrolled.has(norm(n))).map(n => n.trim()))];
      if (dupes.length) {
        return res.status(409).json({
          error: 'This student is already enrolled in: ' + dupes.join(', ') + '. Please pick a different course.'
        });
      }
    }
    // Auto-generate student code: STU + YYMMDD + running count (e.g. STU260714145).
    // A manually-supplied unique student_code is respected as an override.
    const admDate = admission_date || new Date().toISOString().slice(0, 10);
    const plan = fee_plan || '3-installment';
    // Reuse the existing student record for a RETURNING person (matched by email →
    // same user account) so additional courses attach as new invoices/installments
    // to ONE student, instead of spawning duplicate student rows. A brand-new
    // person still gets a fresh student record + code.
    let stuId, code, reusedStudent = false;
    const priorStudent = existing
      ? await db.prepare('SELECT * FROM students WHERE user_id=? ORDER BY id ASC LIMIT 1').get(userId)
      : null;
    if (priorStudent) {
      reusedStudent = true;
      stuId = priorStudent.id;
      code = priorStudent.student_code;
      // Accumulate this admission's fee footprint onto the existing record; keep the
      // primary batch/centre if one is already set (the new batch is still linked
      // via the enrollments row below).
      await db.prepare(`UPDATE students SET
          total_fee = COALESCE(total_fee,0) + ?,
          base_fee = COALESCE(base_fee,0) + ?,
          center_discount_amount = COALESCE(center_discount_amount,0) + ?,
          manual_discount_amount = COALESCE(manual_discount_amount,0) + ?,
          gst_amount = COALESCE(gst_amount,0) + ?,
          batch_id = COALESCE(batch_id, ?),
          center_id = COALESCE(center_id, ?)
        WHERE id = ?`).run(
        total_fee||0, feeBreakup.base||0, feeBreakup.centerDisc||0, feeBreakup.manualDisc||0, feeBreakup.gstAmt||0,
        batch_id||null, center_id||null, stuId);
    } else {
      code = await require('../codegen').resolveCode({
        table: 'students', prefix: name, provided: req.body.student_code, fromName: true
      });
      const stuRes = await db.prepare(
        `INSERT INTO students (student_code,user_id,batch_id,center_id,phone,total_fee,fee_plan,admission_date,parent_phone,
          parent_email,guardian_name,
          base_fee,center_discount_amount,manual_discount_amount,gst_applied,gst_amount)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(code, userId, batch_id||null, center_id||null, phone||null, total_fee||null, plan, admDate, parent_phone||null,
        guardian_email, guardian_name,
        feeBreakup.base||null, feeBreakup.centerDisc||0, feeBreakup.manualDisc||0, feeBreakup.gstApplied||0, feeBreakup.gstAmt||0);
      stuId = stuRes.lastInsertRowid;
    }
    // Create an enrollment row for every selected batch (primary + any extras).
    const enrolBatches = [...new Set([...(batch_id ? [parseInt(batch_id) || 0] : []), ...batchIdList].filter(Boolean))];
    for (const bId of enrolBatches) {
      await db.prepare(`INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'active',NULL)
        ON CONFLICT (student_id,batch_id) DO UPDATE SET status='active', ended_date=NULL`).run(stuId, bId);
    }
    // Auto-generate installments based on fee_plan (built from the NET payable in total_fee)
    const createdInstIds = [];
    if (total_fee && plan !== 'no-fee') {
      const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status) VALUES (?,?,?,?,?)');
      // When reusing an existing student, continue numbering after their current
      // schedule so a new course's installments never collide with earlier ones.
      const startNum = reusedStudent
        ? Number((await db.prepare('SELECT COALESCE(MAX(installment_number),0) AS n FROM installments WHERE student_id=?').get(stuId)).n)
        : 0;
      // Custom plan: honour the exact, possibly-unequal schedule sent by the client.
      const cleanCustom = (plan === 'custom' && Array.isArray(custom_installments))
        ? custom_installments
            .map((r, i) => ({
              amount: Math.round(Number(r && r.amount) || 0),
              due: (r && r.due_date) ? String(r.due_date).slice(0, 10) : null
            }))
            .filter(r => r.amount > 0)
        : [];
      if (plan === 'custom' && cleanCustom.length) {
        for (let i = 0; i < cleanCustom.length; i++) {
          let due = cleanCustom[i].due;
          if (!due) { const d = new Date(admDate); d.setMonth(d.getMonth() + i); due = d.toISOString().slice(0, 10); }
          const _ci = await insertInst.run(stuId, startNum + i + 1, cleanCustom[i].amount, due, 'pending');
          if (_ci && _ci.lastInsertRowid) createdInstIds.push(_ci.lastInsertRowid);
        }
      } else {
        const planCounts = { 'lump-sum': 1, '3-installment': 3, '6-installment': 6 };
        const numInst = planCounts[plan] || 1;
        const feeWithExtra = plan === '6-installment' ? total_fee * 1.03 : total_fee;
        const baseAmt = Math.round(feeWithExtra / numInst);
        for (let i = 0; i < numInst; i++) {
          const due = new Date(admDate);
          due.setMonth(due.getMonth() + i);
          const _ci = await insertInst.run(stuId, startNum + i + 1, baseAmt, due.toISOString().slice(0, 10), 'pending');
          if (_ci && _ci.lastInsertRowid) createdInstIds.push(_ci.lastInsertRowid);
        }
      }
    }
    // Raise an invoice for this admission (only when a fee was actually charged)
    let invoice = null;
    if (feeBreakup.base > 0) {
      const invNo = await nextInvoiceNumber();
      const due = new Date(admDate); due.setDate(due.getDate() + 7);
      const dueDate = due.toISOString().slice(0, 10);
      const invRes = await db.prepare(
        `INSERT INTO invoices (invoice_number,student_id,center_id,course_name,course_items,base_fee,
          center_discount_amount,manual_discount_amount,discount_total,taxable_amount,
          gst_applied,gst_amount,total,fee_plan,invoice_date,due_date)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(invNo, stuId, center_id||null, course_name||null, courseItemsJson, feeBreakup.base,
        feeBreakup.centerDisc, feeBreakup.manualDisc, feeBreakup.discTotal, feeBreakup.taxable,
        feeBreakup.gstApplied, feeBreakup.gstAmt, feeBreakup.total, plan, admDate, dueDate);
      // Link the installments raised for THIS admission to THIS invoice, so each receipt
      // resolves to the invoice for the course it actually paid (see fees.js receipt query).
      const newInvId = invRes && invRes.lastInsertRowid;
      if (newInvId && createdInstIds.length) {
        await db.prepare(
          `UPDATE installments SET invoice_id=? WHERE id IN (${createdInstIds.map(() => '?').join(',')})`
        ).run(newInvId, ...createdInstIds);
      }
      invoice = { invoice_number: invNo, invoice_date: admDate, due_date: dueDate, ...feeBreakup };
    }
    // Welcome email with credentials. The student login is always `email` (the
    // real address if supplied, otherwise the auto-generated @rooman.local one —
    // which is still a valid login even though it has no inbox). We send:
    //   • to the student — only when a real inbox was supplied
    //   • to the guardian — whenever a guardian email was supplied
    // Both messages carry the SAME student login. Fire-and-forget (non-fatal).
    try {
      const { resolveBaseUrl } = require('../lib/base-url');
      const loginUrl = resolveBaseUrl(req);
      if (realEmailProvided && !reusedStudent) {
        notify.sendWelcomeCredentials({ to: email, name, role: 'Student', password: 'student123', loginUrl });
      }
      if (guardian_email && !reusedStudent) {
        // Guardian gets the student's login details (not their own address), so we
        // build a tailored message rather than the generic welcome helper.
        notify.sendEmail(
          guardian_email,
          'Rooman ERP — Login Details for ' + name,
          '<p>Dear ' + (guardian_name || 'Guardian') + ',</p>'
          + '<p>A student account has been created for <strong>' + name + '</strong> on the Rooman ERP. '
          + 'Please keep these login details safe.</p>'
          + '<p>' + (loginUrl ? '<strong>Login:</strong> <a href="' + loginUrl + '">' + loginUrl + '</a><br>' : '')
          + '<strong>Email:</strong> ' + email + '<br>'
          + '<strong>Temporary password:</strong> student123</p>'
          + '<p>Please ask your ward to change this password after their first sign-in.</p>'
          + '<p>— Rooman Technologies</p>'
        ).catch(() => {});
      }
    } catch (e) { /* non-fatal */ }
    res.status(201).json({ id: stuId, student_code: code, email, invoice, fee_breakup: feeBreakup, reused: reusedStudent,
      message: reusedStudent
        ? 'Course added to existing student ' + code + '. A new invoice was raised.'
        : 'Student added. Default password: student123' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/invoice/:invoiceNumber — full invoice for rendering/reprinting,
// joined with student name + the center's saved bank details.
router.get('/invoice/:invoiceNumber', async (req, res) => {
  try {
    // By default we return the LATEST revision of this number. When a specific row id
    // is supplied (?id=), return exactly that invoice instead — this lets the UI open a
    // cancelled invoice or a superseded older revision precisely, for audit/reprint.
    const wantId = req.query && req.query.id != null && !isNaN(Number(req.query.id)) ? parseInt(req.query.id) : null;
    const baseSelect = `
      SELECT inv.*, u.name AS student_name, s.student_code, s.phone AS student_phone, s.admission_date,
        u.email AS student_email,
        ctr.name AS center_name, ctr.code AS center_code, ctr.city AS center_city, ctr.state AS center_state,
        ctr.discount_type AS center_discount_type, ctr.discount_value AS center_discount_value,
        ctr.bank_name, ctr.bank_account_name, ctr.bank_account_number, ctr.bank_ifsc, ctr.bank_upi
      FROM invoices inv
      JOIN students s ON inv.student_id = s.id
      JOIN users u ON s.user_id = u.id
      LEFT JOIN centers ctr ON inv.center_id = ctr.id`;
    const inv = wantId != null
      ? await db.prepare(baseSelect + ` WHERE inv.id = ? AND inv.invoice_number = ?`).get(wantId, req.params.invoiceNumber)
      : await db.prepare(baseSelect + ` WHERE inv.invoice_number = ? ORDER BY inv.revision DESC, inv.id DESC LIMIT 1`).get(req.params.invoiceNumber);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    // Installment schedule for this student
    inv.installments = await db.prepare('SELECT id, installment_number, amount, due_date, status, is_cancelled, cancelled_reason, cancelled_at, cancels_installment_id, receipt_number FROM installments WHERE student_id=? ORDER BY installment_number').all(inv.student_id);
    // Amount actually collected = only valid (non-cancelled) paid installments.
    inv.amount_paid = (await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=0").get(inv.student_id)).t || 0;
    inv.cancelled_amount = (await db.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=1").get(inv.student_id)).t || 0;
    res.json(inv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/invoice/:invoiceNumber/pdf — render the invoice as a real PDF.
// Served inline so it opens in the browser tab (with a built-in download button).
// Pass ?dl=1 to force a file download instead of inline preview.
router.get('/invoice/:invoiceNumber/pdf', async (req, res) => {
  try {
    const out = await pdfDocs.buildInvoicePdf(req.params.invoiceNumber);
    if (!out) return res.status(404).json({ error: 'Invoice not found' });
    const disp = req.query.dl ? 'attachment' : 'inline';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disp}; filename="${out.filename}"`);
    res.send(out.buffer);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/invoice/:invoiceNumber/cancel — void an invoice (accounting rule:
// financial documents are never deleted, only voided and kept on record). The row
// stays with a red VOID stamp; a corrected invoice can then be reissued (see /reissue).
router.post('/invoice/:invoiceNumber/cancel', requirePerm('edit_fees'), async (req, res) => {
  try {
    const reason = (req.body && req.body.reason ? String(req.body.reason) : '').trim();
    if (!reason) return res.status(400).json({ error: 'A cancellation reason is required' });
    // Cancel the LATEST revision of this number (older revisions are already voided).
    const inv = await db.prepare('SELECT id, is_cancelled FROM invoices WHERE invoice_number=? ORDER BY revision DESC, id DESC LIMIT 1').get(req.params.invoiceNumber);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (Number(inv.is_cancelled) === 1) return res.status(400).json({ error: 'This invoice is already cancelled' });
    await db.prepare("UPDATE invoices SET is_cancelled=1, cancelled_reason=?, cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(reason, inv.id);
    // Fire-and-forget cancellation notice to the student (real inboxes only).
    try {
      const info = await db.prepare(`SELECT inv.invoice_number, inv.total, u.name AS student_name, u.email AS student_email
        FROM invoices inv JOIN students s ON inv.student_id=s.id JOIN users u ON s.user_id=u.id WHERE inv.id=?`).get(inv.id);
      const to = info && info.student_email;
      if (to && !/@rooman\.local$/i.test(to)) {
        const html = `<p>Dear ${info.student_name || 'Student'},</p><p>This is to inform you that your invoice <strong>${info.invoice_number || ''}</strong> (₹${Number(info.total||0).toLocaleString('en-IN')}) has been <strong>cancelled</strong>.</p><p><strong>Reason:</strong> ${reason}</p><p>If a corrected invoice applies, it will be issued separately. For any queries, write to accounts@rooman.net.</p><br><p>— Rooman Technologies</p>`;
        notify.sendEmail(to, `Invoice Cancelled — ${info.invoice_number || ''}`, html).catch(() => {});
      }
    } catch (_) { /* non-fatal */ }
    res.json({ success: true, message: 'Invoice cancelled' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/invoice/:invoiceNumber/reissue — issue a corrected invoice with a
// NEW number to replace a cancelled one. The original MUST be cancelled first. The
// new invoice is linked back to the original via cancels_invoice_id. Editable fields
// (course, base fee, discount, GST, due date) are recomputed server-side.
router.post('/invoice/:invoiceNumber/reissue', requirePerm('edit_fees'), async (req, res) => {
  try {
    // A number can now hold several revisions (Rev 1, Rev 2…). Target the LATEST one.
    const orig = await db.prepare('SELECT * FROM invoices WHERE invoice_number=? ORDER BY revision DESC, id DESC LIMIT 1').get(req.params.invoiceNumber);
    if (!orig) return res.status(404).json({ error: 'Original invoice not found' });
    if (Number(orig.is_cancelled) !== 1) return res.status(400).json({ error: 'The original invoice must be cancelled before a corrected one can be reissued' });
    const { course_name, base_fee, manual_discount, manual_discount_type, gst_applied, due_date, installments } = req.body || {};
    const newBase = (base_fee != null && !isNaN(Number(base_fee))) ? Number(base_fee) : Number(orig.base_fee) || 0;
    if (newBase <= 0) return res.status(400).json({ error: 'Base fee must be greater than zero' });
    const newCourse = (course_name != null && String(course_name).trim()) ? String(course_name).trim() : orig.course_name;
    // Recompute the authoritative fee breakup with the original centre's discount rules.
    const fb = await computeFeeBreakup({
      base: newBase,
      center_id: orig.center_id,
      manual_discount: manual_discount,
      manual_discount_type: manual_discount_type || 'flat',
      gst_applied: (gst_applied === undefined ? orig.gst_applied : gst_applied) ? 1 : 0
    });
    // When an edited installment schedule is sent, validate it up-front (the actual
    // DB reconciliation happens after the new invoice row is inserted). The schedule
    // must reconcile exactly to the corrected invoice total.
    let cleanInst = null;
    if (Array.isArray(installments)) {
      cleanInst = installments
        .map(r => ({ amount: Math.round(Number(r && r.amount) || 0), due: (r && r.due_date) ? String(r.due_date).slice(0, 10) : null }))
        .filter(r => r.amount > 0);
      if (!cleanInst.length) return res.status(400).json({ error: 'At least one installment with an amount greater than zero is required' });
      const schedTotal = cleanInst.reduce((s, r) => s + r.amount, 0);
      if (schedTotal !== Math.round(fb.total)) {
        return res.status(400).json({ error: `Installment schedule total (\u20B9${schedTotal.toLocaleString('en-IN')}) must equal the corrected invoice total (\u20B9${Math.round(fb.total).toLocaleString('en-IN')})` });
      }
      // Never drop a paid installment (it has a receipt on record): the new schedule
      // must keep at least as many rows as there are already-paid installments. Only
      // LIVE rows count — cancelled/voided receipts are audit artifacts, not schedule slots.
      const existingInst = await db.prepare('SELECT id, installment_number, status FROM installments WHERE student_id=? AND COALESCE(is_cancelled,0)=0 ORDER BY installment_number').all(orig.student_id);
      const paidRows = existingInst.filter(e => e.status === 'paid');
      if (cleanInst.length < paidRows.length) {
        return res.status(400).json({ error: `The schedule must keep at least ${paidRows.length} installment(s) because ${paidRows.length} have already been paid and cannot be removed` });
      }
    }
    // Single itemised line reflecting the corrected course + base fee.
    const courseItemsJson = JSON.stringify([{ name: newCourse || 'Course Fee', fee: fb.base }]);
    // A corrected invoice keeps the SAME number as the one it replaces and bumps the
    // revision (Rev 1 -> Rev 2). The cancelled original stays on record for audit.
    const invNo = orig.invoice_number;
    const newRev = (Number(orig.revision) || 1) + 1;
    const today = new Date().toISOString().slice(0, 10);
    const newDue = (due_date && String(due_date).trim()) ? String(due_date).trim() : orig.due_date;
    const row = await db.prepare(
      `INSERT INTO invoices (invoice_number,revision,student_id,center_id,course_name,course_items,base_fee,
        center_discount_amount,manual_discount_amount,discount_total,taxable_amount,
        gst_applied,gst_amount,total,fee_plan,invoice_date,due_date,is_cancelled,cancels_invoice_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?) RETURNING id`
    ).get(invNo, newRev, orig.student_id, orig.center_id, newCourse, courseItemsJson, fb.base,
      fb.centerDisc, fb.manualDisc, fb.discTotal, fb.taxable, fb.gstApplied, fb.gstAmt, fb.total,
      orig.fee_plan, today, newDue, orig.id);
    // Reconcile the installment schedule when an edited one was supplied. Existing rows
    // are updated in place (index-aligned) so already-paid rows keep their receipt,
    // paid_date and status; extra rows are inserted; surplus UNPAID rows are removed.
    if (cleanInst) {
      // Reconcile ONLY the live schedule; cancelled/voided receipt rows are left
      // untouched (they are kept purely for the audit trail, not as schedule slots).
      const existing = await db.prepare('SELECT * FROM installments WHERE student_id=? AND COALESCE(is_cancelled,0)=0 ORDER BY installment_number').all(orig.student_id);
      const updInst = db.prepare('UPDATE installments SET installment_number=?, amount=?, due_date=? WHERE id=?');
      const renumInst = db.prepare('UPDATE installments SET installment_number=? WHERE id=?');
      const insInst = db.prepare("INSERT INTO installments (student_id, installment_number, amount, due_date, status) VALUES (?,?,?,?,'pending')");
      const delInst = db.prepare('DELETE FROM installments WHERE id=?');
      for (let i = 0; i < cleanInst.length; i++) {
        let due = cleanInst[i].due;
        if (!due) { const d = new Date(today); d.setMonth(d.getMonth() + i); due = d.toISOString().slice(0, 10); }
        if (i < existing.length) {
          // A paid row keeps its recorded amount & date (a receipt was already issued);
          // only its ordering number is refreshed. Unpaid rows are fully updated.
          if (existing[i].status === 'paid') await renumInst.run(i + 1, existing[i].id);
          else await updInst.run(i + 1, cleanInst[i].amount, due, existing[i].id);
        } else {
          await insInst.run(orig.student_id, i + 1, cleanInst[i].amount, due);
        }
      }
      // Remove any leftover rows beyond the new schedule length — but only unpaid ones.
      for (let i = cleanInst.length; i < existing.length; i++) {
        if (existing[i].status !== 'paid') await delInst.run(existing[i].id);
      }
    }
    // Email the corrected invoice PDF to the student; skip entirely if the PDF can't be built.
    (async () => {
      try {
        const info = await db.prepare(`SELECT u.name AS student_name, u.email AS student_email
          FROM invoices inv JOIN students s ON inv.student_id=s.id JOIN users u ON s.user_id=u.id WHERE inv.id=?`).get(row.id);
        const to = info && info.student_email;
        if (!to || /@rooman\.local$/i.test(to)) return;
        const invOut = await pdfDocs.buildInvoicePdf(invNo).catch(() => null);
        if (!invOut) return;
        const html = `<p>Dear ${info.student_name || 'Student'},</p><p>Please find attached your <strong>corrected invoice ${invNo}</strong> (₹${Number(fb.total).toLocaleString('en-IN')}), issued to replace a cancelled invoice.</p><p>For any queries, write to accounts@rooman.net.</p><br><p>— Rooman Technologies</p>`;
        notify.sendEmail(to, `Your Corrected Invoice — ${invNo}`, html, [{ filename: invOut.filename, content: invOut.buffer, contentType: 'application/pdf' }]).catch(() => {});
      } catch (_) { /* non-fatal */ }
    })();
    res.json({ message: 'Corrected invoice issued', invoice_number: invNo, revision: newRev, id: row.id, total: fb.total });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/email-docs — email the student ONE message with the invoice
// (and, when a paid installment id is supplied, the receipt too) attached as PDFs.
// Body: { invoice_number, installment_id? }
router.post('/email-docs', async (req, res) => {
  try {
    const { invoice_number, installment_id } = req.body || {};
    if (!invoice_number) return res.status(400).json({ error: 'invoice_number is required' });

    const invOut = await pdfDocs.buildInvoicePdf(invoice_number);
    if (!invOut) return res.status(404).json({ error: 'Invoice not found' });

    const to = invOut.inv.student_email;
    const studentName = invOut.inv.student_name || 'Student';
    const attachments = [{ filename: invOut.filename, content: invOut.buffer, contentType: 'application/pdf' }];

    let receiptNumber = null;
    if (installment_id) {
      const recOut = await pdfDocs.buildReceiptPdf(installment_id).catch(() => null);
      if (recOut) {
        attachments.push({ filename: recOut.filename, content: recOut.buffer, contentType: 'application/pdf' });
        receiptNumber = recOut.receipt && recOut.receipt.receipt_number;
      }
    }

    // Don't attempt delivery to the auto-generated placeholder addresses.
    if (!to || /@rooman\.local$/i.test(to)) {
      return res.json({ sent: false, reason: 'no real email on file', to: to || null, attachments: attachments.length });
    }

    const both = attachments.length > 1;
    const subject = both
      ? `Your Rooman Admission Documents — Invoice ${invoice_number}${receiptNumber ? ' & Receipt ' + receiptNumber : ''}`
      : `Your Rooman Invoice — ${invoice_number}`;
    const html = `<p>Dear ${studentName},</p>
      <p>Welcome to Rooman Technologies! Please find your ${both ? 'invoice and payment receipt' : 'invoice'} attached to this email as PDF${both ? 's' : ''}.</p>
      <p><strong>Invoice No:</strong> ${invoice_number}${receiptNumber ? `<br><strong>Receipt No:</strong> ${receiptNumber}` : ''}</p>
      <p>Keep these documents for your records. For any queries, write to accounts@rooman.net.</p>
      <br><p>— Rooman Technologies</p>`;

    const result = await notify.sendEmail(to, subject, html, attachments);
    const sent = !(result && (result.skipped || result.error));
    res.json({ sent, to, attachments: attachments.length, invoice_number, receipt_number: receiptNumber, detail: result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Guarded per-field: changing an existing value needs "Edit Student Records"
// (edit_records); filling a blank field needs "Update Students" (update_students).
// The Students module has no `edit_students` key, so its "edit" is the core perm.
router.put('/:id', async (req, res) => {
  try {
    const { name, email, phone, batch_id, batch_ids, center_id, total_fee, admission_date, status, fee_plan,
      course_items, course_name } = req.body;
    // Guardian details: guardian_email maps to the parent_email column.
    const guardian_name = req.body.guardian_name;
    const guardian_email = (req.body.guardian_email !== undefined) ? req.body.guardian_email : req.body.parent_email;
    // Load current values (name/email live on the users row) so we can tell a
    // blank-fill (Update) apart from a change-to-existing (Edit).
    const stu = await db.prepare(`SELECT s.user_id, s.batch_id, s.phone, s.total_fee, s.center_id,
        s.admission_date, s.status, s.fee_plan, s.parent_email, s.guardian_name, u.name, u.email
      FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?`).get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    const _fp = await checkFieldEdits(req.user.role, { edit: 'edit_records', update: 'update_students' }, stu,
      { name, email, phone, batch_id, center_id, total_fee, admission_date, status });
    if (!_fp.ok) return res.status(403).json({ error: _fp.error });
    // Update name/email in users table
    if (stu) {
      if (name)  await db.prepare('UPDATE users SET name=? WHERE id=?').run(name, stu.user_id);
      if (email) await db.prepare('UPDATE users SET email=? WHERE id=?').run(email, stu.user_id);
    }
    // Only set fields that were actually provided (not undefined); null = clear the field
    const fields = [];
    const vals   = [];
    if (batch_id      !== undefined) { fields.push('batch_id=?');       vals.push(batch_id      ?? null); }
    if (center_id     !== undefined) { fields.push('center_id=?');      vals.push(center_id     ?? null); }
    if (phone         !== undefined) { fields.push('phone=?');          vals.push(phone         || null); }
    if (total_fee     !== undefined) { fields.push('total_fee=?');      vals.push(total_fee     ?? null); }
    if (admission_date!== undefined) { fields.push('admission_date=?'); vals.push(admission_date|| null); }
    if (status        !== undefined) { fields.push('status=?');         vals.push(status        || null); }
    // fee_plan updates the stored plan only; existing installments are NOT
    // regenerated here so recorded payments are never disturbed.
    if (fee_plan      !== undefined && fee_plan !== '') { fields.push('fee_plan=?'); vals.push(fee_plan); }
    if (guardian_name !== undefined) { fields.push('guardian_name=?');  vals.push(guardian_name || null); }
    if (guardian_email!== undefined) { fields.push('parent_email=?');   vals.push(guardian_email|| null); }
    if (fields.length) {
      vals.push(req.params.id);
      await db.prepare(`UPDATE students SET ${fields.join(',')} WHERE id=?`).run(...vals);
    }
    // Batch reassignment: close out the old enrollment, open a new one — so certificates
    // and attendance can still be tracked separately per batch after a move.
    if (batch_id !== undefined && stu && (batch_id ?? null) !== (stu.batch_id ?? null)) {
      if (stu.batch_id) {
        const wasCertified = await db.prepare("SELECT id FROM certificates WHERE student_id=? AND batch_id=? AND status='issued'").get(req.params.id, stu.batch_id);
        await db.prepare("UPDATE enrollments SET status=?, ended_date=? WHERE student_id=? AND batch_id=?")
          .run(wasCertified ? 'completed' : 'transferred', new Date().toISOString().slice(0, 10), req.params.id, stu.batch_id);
      }
      if (batch_id) {
        await db.prepare(`INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'active',NULL)
          ON CONFLICT (student_id,batch_id) DO UPDATE SET status='active', ended_date=NULL`).run(req.params.id, batch_id);
      }
    }
    // Ticked batches to distribute: the primary batch stays on THIS record; matching
    // batches are handed to the new per-course records below; anything left over
    // becomes an additive enrolment on this record.
    const tickedBatchIds = Array.isArray(batch_ids)
      ? [...new Set(batch_ids.map(b => parseInt(b) || 0).filter(Boolean))] : [];

    // ── Add NEW courses selected on the edit form ─────────────────────────────
    // Each newly-selected course becomes its OWN student record for the same person
    // (same user_id / email), mirroring how multi-course students like Sanvi are
    // stored. This lets the profile show per-course batch, fee and installments
    // cleanly. Courses the person already holds (on ANY of their records) are skipped.
    const addedCourses = [];
    const consumedBatchIds = new Set();
    try {
      const norm = x => String(x || '').trim().toLowerCase();
      // Courses already held across ALL of this person's records (by user_id).
      const prior = await db.prepare(
        `SELECT i.course_name, i.course_items FROM invoices i
           JOIN students s2 ON i.student_id = s2.id
          WHERE s2.user_id = ?`).all(stu.user_id);
      const enrolled = new Set();
      for (const p of prior) {
        let items = [];
        try { items = p.course_items ? (typeof p.course_items === 'string' ? JSON.parse(p.course_items) : p.course_items) : []; } catch (e) { items = []; }
        if (Array.isArray(items) && items.length) items.forEach(it => { if (it && it.name) enrolled.add(norm(it.name)); });
        else if (p.course_name) String(p.course_name).split('+').forEach(n => enrolled.add(norm(n)));
      }
      // Incoming selection: prefer itemised {name, fee}; fall back to "A + B" name.
      let incoming = [];
      if (Array.isArray(course_items) && course_items.length) {
        incoming = course_items.map(it => ({ name: String(it && it.name || '').trim(), fee: Number(it && it.fee) || 0 })).filter(it => it.name);
      } else if (course_name) {
        incoming = String(course_name).split('+').map(n => ({ name: n.trim(), fee: 0 })).filter(it => it.name);
      }
      // Keep only courses not already enrolled (and unique within this request).
      const seen = new Set();
      const newCourses = incoming.filter(c => {
        const k = norm(c.name);
        if (!k || enrolled.has(k) || seen.has(k)) return false;
        seen.add(k); return true;
      });
      if (newCourses.length) {
        const codegen = require('../codegen');
        const plan = (fee_plan && fee_plan !== '') ? fee_plan : (stu.fee_plan || '3-installment');
        const admDate = (stu.admission_date || new Date().toISOString().slice(0, 10));
        const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status, invoice_id) VALUES (?,?,?,?,?,?)');
        // Map each ticked batch to its course so a new course can claim its own batch.
        const batchByCourse = new Map();
        if (tickedBatchIds.length) {
          const rows = await db.prepare(`SELECT id, course_id FROM batches WHERE id IN (${tickedBatchIds.map(() => '?').join(',')})`).all(...tickedBatchIds);
          for (const r of rows) { if (r.course_id != null && !batchByCourse.has(Number(r.course_id))) batchByCourse.set(Number(r.course_id), r.id); }
        }
        for (const nc of newCourses) {
          const fee = Number(nc.fee) || 0;
          // Resolve the course id by name so we can grab a matching ticked batch.
          const courseRow = await db.prepare('SELECT id FROM courses WHERE LOWER(name)=?').get(norm(nc.name));
          let newBatchId = null;
          if (courseRow && batchByCourse.has(Number(courseRow.id))) {
            newBatchId = batchByCourse.get(Number(courseRow.id));
            consumedBatchIds.add(newBatchId);
          }
          // New student record for this single course (same person / email).
          const newCode = await codegen.resolveCode({ table: 'students', prefix: stu.name, fromName: true });
          const insRes = await db.prepare(
            `INSERT INTO students (student_code,user_id,batch_id,center_id,phone,total_fee,base_fee,fee_plan,admission_date,parent_email,guardian_name)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)`
          ).run(newCode, stu.user_id, newBatchId, (center_id ?? stu.center_id) || null, stu.phone || null,
            fee, fee, plan, admDate, stu.parent_email || null, stu.guardian_name || null);
          const newSid = insRes.lastInsertRowid;
          // Invoice for this course on the new record.
          const invNo = await nextInvoiceNumber();
          const idue = new Date(admDate); idue.setDate(idue.getDate() + 7);
          const invRes = await db.prepare(
            `INSERT INTO invoices (invoice_number,student_id,center_id,course_name,course_items,base_fee,
              center_discount_amount,manual_discount_amount,discount_total,taxable_amount,
              gst_applied,gst_amount,total,fee_plan,invoice_date,due_date)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
          ).run(invNo, newSid, (center_id ?? stu.center_id) || null, nc.name,
            JSON.stringify([{ name: nc.name, fee }]), fee, 0, 0, 0, fee, 0, 0, fee, plan,
            admDate, idue.toISOString().slice(0, 10));
          const newInvId = invRes && invRes.lastInsertRowid;
          // Installments on the new record, numbered from 1 — stamped with this course's invoice.
          if (fee > 0 && plan !== 'no-fee') {
            const planCounts = { 'full': 1, 'lump-sum': 1, '3-installment': 3, '6-installment': 6 };
            const numInst = planCounts[plan] || 1;
            const feeWithExtra = plan === '6-installment' ? fee * 1.03 : fee;
            const baseAmt = Math.round(feeWithExtra / numInst);
            for (let i = 0; i < numInst; i++) {
              const d = new Date(admDate); d.setMonth(d.getMonth() + i);
              await insertInst.run(newSid, i + 1, baseAmt, d.toISOString().slice(0, 10), 'pending', newInvId || null);
            }
          }
          // Enrolment for the batch assigned to this course record.
          if (newBatchId) {
            await db.prepare(`INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'active',NULL)
              ON CONFLICT (student_id,batch_id) DO UPDATE SET status='active', ended_date=NULL`).run(newSid, newBatchId);
          }
          addedCourses.push(nc.name);
        }
      }
    } catch (e) { /* course-add is best-effort; core edit already saved */ }

    // Any ticked batches NOT claimed by a new course become additive enrolments on
    // the edited record (its primary batch is already handled above).
    for (const bId of tickedBatchIds) {
      if (consumedBatchIds.has(bId) || (batch_id ?? null) === bId) continue;
      await db.prepare(`INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'active',NULL)
        ON CONFLICT (student_id,batch_id) DO UPDATE SET status='active', ended_date=NULL`).run(req.params.id, bId);
    }

    // Return updated record so front-end can verify
    const updated = await db.prepare(`SELECT s.*, u.name, b.name as batch_name, ctr.name as center_name
      FROM students s JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE s.id=?`).get(req.params.id);
    res.json({ message: 'Updated', student: updated, added_courses: addedCourses });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


router.post('/:id/notify', async (req, res) => {
  try {
    const s = await db.prepare(`SELECT s.*, u.name, u.email as user_email FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?`).get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Student not found' });
    const { channel, message, subject } = req.body;
    const notif = require('../notifications');

    if (channel === 'whatsapp') {
      if (!s.phone && !s.parent_phone) return res.status(400).json({ error: 'No phone number for student' });
      const r = await notif.sendWhatsAppText(s.phone || s.parent_phone, message || 'Hello from Rooman ERP');
      if (r.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
      if (r.error || r.ok !== true) return res.status(502).json({ error: 'WhatsApp NOT delivered: ' + (r.error || r.info || 'this contact has no open 24-hour session — they must message us first, or use an approved template') });
      return res.json({ message: 'WhatsApp sent' });
    }
    if (channel === 'email') {
      if (!s.user_email) return res.status(400).json({ error: 'No email for student' });
      const r = await notif.sendEmail(s.user_email, subject || 'Message from Rooman ERP', message || 'Hello from Rooman ERP');
      if (r.skipped) return res.status(400).json({ error: 'Email is not configured (missing SMTP credentials)' });
      if (r.error) return res.status(502).json({ error: 'Email send failed: ' + r.error });
      return res.json({ message: 'Email sent' });
    }
    if (channel === 'sms') {
      if (!s.phone) return res.status(400).json({ error: 'No phone for student' });
      await notif.sendSMS(s.phone, message || 'Hello from Rooman ERP');
      return res.json({ message: 'SMS sent' });
    }
    res.status(400).json({ error: 'Unknown channel: ' + channel });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/call', async (req, res) => {
  try {
    const s = await db.prepare('SELECT s.*, u.name FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?').get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Student not found' });
    const phone = s.phone;
    if (!phone) return res.status(400).json({ error: 'No phone number for this student' });
    const sid = process.env.EXOTEL_SID, key = process.env.EXOTEL_API_KEY, token = process.env.EXOTEL_API_TOKEN;
    const callerId = process.env.EXOTEL_CALLER_ID, subdomain = process.env.EXOTEL_SUBDOMAIN || 'api.exotel.com';
    if (!sid || !key || !token || !callerId) {
      return res.status(400).json({ error: 'Exotel not configured. Please set credentials in Settings → Integrations.' });
    }
    const cleanPhone = phone.replace(/\D/g,'').replace(/^(\+91|91)?/, '+91');
    const url = `https://${subdomain}/v1/Accounts/${sid}/Calls/connect`;
    const callBody = new URLSearchParams({ From: cleanPhone, To: callerId, CallerId: callerId });
    const auth = Buffer.from(`${key}:${token}`).toString('base64');
    const resp = await fetch(url, { method: 'POST', body: callBody, headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${auth}` } });
    if (!resp.ok) throw new Error('Exotel call failed: HTTP ' + resp.status);
    const data = await resp.json().catch(() => ({}));
    res.json({ message: 'Call initiated', callSid: data.Call && data.Call.Sid });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/:id/documents — list a student's documents
router.get('/:id/documents', requirePerm('view_students'), async (req, res) => {
  try {
    await _ensureDocTable();
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    const rows = await db.prepare('SELECT id, label, file_name, uploaded_at FROM user_documents WHERE user_id=? ORDER BY id').all(stu.user_id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/:id/documents/:docId — download one document
router.get('/:id/documents/:docId', requirePerm('view_students'), async (req, res) => {
  try {
    await _ensureDocTable();
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    const d = await db.prepare('SELECT * FROM user_documents WHERE id=? AND user_id=?').get(req.params.docId, stu.user_id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    const p = path.join(DOC_DIR, d.stored_name);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'File missing on server' });
    res.download(p, d.file_name);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/:id/documents — upload one named document for a student (max 5MB)
router.post('/:id/documents', requirePerm('edit_records'), _docMw, async (req, res) => {
  try {
    await _ensureDocTable();
    if (!_memUpload) return res.status(503).json({ error: 'File uploads unavailable: run npm install multer' });
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
    const label = String(req.body?.label || '').trim() || (req.file.originalname || 'Document');
    const safe = (req.file.originalname || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    const stored = 'u' + stu.user_id + '_' + Date.now() + '_0_' + safe;
    fs.writeFileSync(path.join(DOC_DIR, stored), req.file.buffer);
    await db.prepare(`INSERT INTO user_documents (user_id, label, file_name, stored_name, uploaded_at)
      VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`).run(stu.user_id, label, safe, stored);
    res.json({ message: 'Document uploaded' });
  } catch (e) { res.status(500).json({ error: 'Document upload failed' }); }
});

// DELETE /students/:id/documents/:docId — remove a student document
router.delete('/:id/documents/:docId', requirePerm('edit_records'), async (req, res) => {
  try {
    await _ensureDocTable();
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    const d = await db.prepare('SELECT * FROM user_documents WHERE id=? AND user_id=?').get(req.params.docId, stu.user_id);
    if (!d) return res.status(404).json({ error: 'Document not found' });
    try { fs.unlinkSync(path.join(DOC_DIR, d.stored_name)); } catch (e) {}
    await db.prepare('DELETE FROM user_documents WHERE id=?').run(req.params.docId);
    res.json({ message: 'Document deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/:id/notes — list this person's notes (newest first)
router.get('/:id/notes', requirePerm('view_students'), async (req, res) => {
  try {
    await _ensureNotesTable();
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    const rows = await db.prepare(
      'SELECT id, note, author_name, created_at FROM student_notes WHERE user_id=? ORDER BY id DESC'
    ).all(stu.user_id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/:id/notes — add a note for this person
router.post('/:id/notes', requirePerm('edit_records'), async (req, res) => {
  try {
    await _ensureNotesTable();
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    const note = String(req.body?.note || '').trim();
    if (!note) return res.status(400).json({ error: 'Note cannot be empty' });
    const authorName = (req.user && (req.user.name || req.user.email)) || 'Unknown';
    const authorId = (req.user && req.user.id) || null;
    await db.prepare(
      `INSERT INTO student_notes (user_id, note, author_id, author_name, created_at)
       VALUES (?,?,?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS'))`
    ).run(stu.user_id, note, authorId, authorName);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Failed to add note: ' + e.message }); }
});

// DELETE /students/:id/notes/:noteId — remove a note (admin only)
router.delete('/:id/notes/:noteId', requireRole('admin'), async (req, res) => {
  try {
    await _ensureNotesTable();
    const stu = await db.prepare('SELECT user_id FROM students WHERE id=?').get(req.params.id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    await db.prepare('DELETE FROM student_notes WHERE id=? AND user_id=?').run(req.params.noteId, stu.user_id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bulk student import (Excel/CSV) ─────────────────────────────────────────
// Expected template columns (order does not matter, matched case-insensitively):
//   Name (required), Email, Phone, Course, Centre, Total Fee, Fee Plan,
//   Admission Date, Parent Phone
// Rows that fail validation are skipped and reported; rows whose email/phone
// already exist (or repeat within the file) are reported as duplicates.
let _XLSX;
try { _XLSX = require('xlsx'); } catch (e) {}
const _bulkMw = _memUpload ? _memUpload.single('file') : (req, res, next) => next();
const BULK_COLS = ['Name', 'Email', 'Phone', 'Course', 'Centre', 'Total Fee', 'Fee Plan', 'Admission Date', 'Parent Phone'];
// Only these column headers MUST be present. Everything else (Course, Centre,
// Total Fee, Fee Plan, Admission Date, Parent Phone) is optional, so a minimal
// Name/Email/Phone sheet imports cleanly.
const BULK_REQUIRED_COLS = ['Name', 'Email', 'Phone'];

function _pick(row, key) {
  // case-insensitive lookup with a couple of common aliases
  const aliases = {
    'Name': ['name', 'student name', 'full name'],
    'Email': ['email', 'e-mail'],
    'Phone': ['phone', 'mobile', 'phone number', 'contact'],
    'Course': ['course', 'batch', 'course name'],
    'Centre': ['centre', 'center', 'branch'],
    'Total Fee': ['total fee', 'fee', 'total_fee', 'amount'],
    'Fee Plan': ['fee plan', 'plan', 'fee_plan'],
    'Admission Date': ['admission date', 'admission_date', 'date of admission', 'doa'],
    'Parent Phone': ['parent phone', 'parent_phone', 'guardian phone']
  };
  const wanted = (aliases[key] || [key.toLowerCase()]);
  for (const k of Object.keys(row)) {
    if (wanted.includes(String(k).trim().toLowerCase())) return row[k];
  }
  return '';
}

router.post('/bulk-import',
  requirePerm('edit_records'),
  _bulkMw,
  async (req, res) => {
    try {
      if (!_memUpload || !_XLSX) return res.status(503).json({ error: 'File import unavailable: run npm install multer xlsx' });
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

      const wb = _XLSX.read(req.file.buffer, { type: 'buffer' });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      if (!sheet) return res.status(400).json({ error: 'The file has no readable sheet' });
      const rows = _XLSX.utils.sheet_to_json(sheet, { defval: '' });
      if (!rows.length) return res.status(400).json({ error: 'The file has no data rows' });

      // ── Enforce the template: every expected column header must be present ──
      const present = new Set(Object.keys(rows[0]).map(k => String(k).trim().toLowerCase()));
      const aliasMap = {
        'Name': ['name', 'student name', 'full name'], 'Email': ['email', 'e-mail'],
        'Phone': ['phone', 'mobile', 'phone number', 'contact'], 'Course': ['course', 'batch', 'course name'],
        'Centre': ['centre', 'center', 'branch'], 'Total Fee': ['total fee', 'fee', 'total_fee', 'amount'],
        'Fee Plan': ['fee plan', 'plan', 'fee_plan'], 'Admission Date': ['admission date', 'admission_date', 'date of admission', 'doa'],
        'Parent Phone': ['parent phone', 'parent_phone', 'guardian phone']
      };
      const missing = BULK_REQUIRED_COLS.filter(c => !(aliasMap[c] || [c.toLowerCase()]).some(a => present.has(a)));
      if (missing.length) {
        return res.status(400).json({ error: 'The file is missing required column(s): ' + missing.join(', ') + '. Name, Email and Phone are mandatory. Please add the missing header(s) and try again.' });
      }

      // ── Reference data for name → id mapping ──
      const batches = await db.prepare('SELECT id, name, batch_code, center_id, status FROM batches').all();
      const centers = await db.prepare('SELECT id, name FROM centers').all();
      const batchByName = new Map();
      for (const b of batches) {
        if (b.name) batchByName.set(String(b.name).trim().toLowerCase(), b);
        if (b.batch_code) batchByName.set(String(b.batch_code).trim().toLowerCase(), b);
      }
      const centerByName = new Map();
      for (const c of centers) if (c.name) centerByName.set(String(c.name).trim().toLowerCase(), c);

      // Existing accounts for duplicate detection
      const existingEmails = new Set((await db.prepare('SELECT LOWER(email) as email FROM users').all()).map(r => r.email).filter(Boolean));
      const existingPhones = new Set((await db.prepare("SELECT phone FROM students WHERE phone IS NOT NULL AND phone<>''").all()).map(r => String(r.phone).replace(/\D/g, '')).filter(Boolean));

      const seenEmails = new Set();
      const seenPhones = new Set();
      const imported = [], duplicates = [], errors = [];

      // Login URL for the welcome/credentials email sent to each imported student.
      const { resolveBaseUrl } = require('../lib/base-url');
      const loginUrl = resolveBaseUrl(req);

      const bcrypt = require('bcryptjs');
      const codegen = require('../codegen');
      const validPlans = ['full', 'lump-sum', '3-installment', '6-installment', 'no-fee'];
      const planCounts = { 'full': 1, 'lump-sum': 1, '3-installment': 3, '6-installment': 6 };

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const excelRow = i + 2; // header is row 1
        const name = String(_pick(row, 'Name') || '').trim();
        const rawEmail = String(_pick(row, 'Email') || '').trim().toLowerCase();
        const phone = String(_pick(row, 'Phone') || '').trim();
        const phoneKey = phone.replace(/\D/g, '');
        const courseName = String(_pick(row, 'Course') || '').trim();
        const centreName = String(_pick(row, 'Centre') || '').trim();
        const feeRaw = String(_pick(row, 'Total Fee') || '').replace(/[^0-9.]/g, '');
        let plan = String(_pick(row, 'Fee Plan') || '').trim().toLowerCase().replace(/\s+/g, '-');
        const admissionRaw = String(_pick(row, 'Admission Date') || '').trim();
        const parentPhone = String(_pick(row, 'Parent Phone') || '').trim();

        // Name, Email and Phone are mandatory — skip and report rows missing any of them.
        if (!name)     { errors.push({ row: excelRow, name: '',   reason: 'Name is required' }); continue; }
        if (!rawEmail) { errors.push({ row: excelRow, name,       reason: 'Email is required' }); continue; }
        if (!phone)    { errors.push({ row: excelRow, name,       reason: 'Phone is required' }); continue; }

        // Resolve fee plan
        if (plan && !validPlans.includes(plan)) {
          errors.push({ row: excelRow, name, reason: 'Invalid Fee Plan "' + plan + '" (use: full, 3-installment, 6-installment, lump-sum, no-fee)' });
          continue;
        }
        if (!plan) plan = 'full';

        const total_fee = feeRaw ? Number(feeRaw) : null;

        // Resolve course → batch (if provided)
        let batch = null;
        if (courseName) {
          batch = batchByName.get(courseName.toLowerCase());
          if (!batch) { errors.push({ row: excelRow, name, reason: 'Course/Batch not found: "' + courseName + '"' }); continue; }
        }
        // Resolve centre (if provided), else inherit the batch's centre
        let center = null;
        if (centreName) {
          center = centerByName.get(centreName.toLowerCase());
          if (!center) { errors.push({ row: excelRow, name, reason: 'Centre not found: "' + centreName + '"' }); continue; }
        }
        const center_id = center ? center.id : (batch ? batch.center_id : null);

        // Admission date (accepts YYYY-MM-DD, DD/MM/YYYY, or Excel serials via SheetJS text)
        let admDate = new Date().toISOString().slice(0, 10);
        if (admissionRaw) {
          const d = new Date(admissionRaw);
          if (!isNaN(d.getTime())) admDate = d.toISOString().slice(0, 10);
        }

        // Email: use provided, else auto-generate (same scheme as single create)
        let email = rawEmail;
        if (!email) {
          email = phoneKey ? ('stu.' + phoneKey + '@rooman.local')
            : ('stu.' + name.toLowerCase().replace(/[^a-z0-9]/g, '') + '.' + Date.now() + i + '@rooman.local');
        }

        // ── Duplicate detection (existing DB + within this file) ──
        let dupReason = '';
        if (existingEmails.has(email) || seenEmails.has(email)) dupReason = 'Email already exists: ' + email;
        else if (phoneKey && (existingPhones.has(phoneKey) || seenPhones.has(phoneKey))) dupReason = 'Phone already exists: ' + phone;
        if (dupReason) {
          duplicates.push({ row: excelRow, name, email: rawEmail || email, phone, reason: dupReason });
          continue;
        }

        // ── Create user + student ──
        try {
          const userCode = await codegen.resolveCode({ table: 'users', prefix: name, provided: null, fromName: true });
          const userRes = await db.prepare("INSERT INTO users (name,email,password_hash,role,phone,user_code) VALUES (?,?,?,'student',?,?)").run(
            name, email, bcrypt.hashSync('student123', 10), phone || null, userCode
          );
          const userId = userRes.lastInsertRowid;
          const studentCode = await codegen.resolveCode({ table: 'students', prefix: name, provided: null, fromName: true });
          const stuRes = await db.prepare(
            `INSERT INTO students (student_code,user_id,batch_id,center_id,phone,total_fee,fee_plan,admission_date,parent_phone)
             VALUES (?,?,?,?,?,?,?,?,?)`
          ).run(studentCode, userId, batch ? batch.id : null, center_id, phone || null, total_fee, plan, admDate, parentPhone || null);
          const stuId = stuRes.lastInsertRowid;

          // Enrollment + installments
          if (batch) {
            try {
              await db.prepare(`INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'active',NULL)
                ON CONFLICT (student_id,batch_id) DO UPDATE SET status='active', ended_date=NULL`).run(stuId, batch.id);
            } catch (e) { /* enrollments table optional */ }
          }
          if (total_fee && plan !== 'no-fee') {
            const numInst = planCounts[plan] || 1;
            const feeWithExtra = plan === '6-installment' ? total_fee * 1.03 : total_fee;
            const baseAmt = Math.round(feeWithExtra / numInst);
            const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status) VALUES (?,?,?,?,?)');
            for (let k = 0; k < numInst; k++) {
              const due = new Date(admDate); due.setMonth(due.getMonth() + k);
              await insertInst.run(stuId, k + 1, baseAmt, due.toISOString().slice(0, 10), 'pending');
            }
          }

          // Welcome email with login credentials — mirrors the single-create flow.
          // Only sent when the row carried a REAL email; auto-generated
          // @rooman.local addresses have no inbox. Fire-and-forget (non-fatal).
          if (rawEmail) {
            try {
              notify.sendWelcomeCredentials({ to: rawEmail, name, role: 'Student', password: 'student123', loginUrl })
                .catch(() => {});
            } catch (e) { /* non-fatal */ }
          }

          seenEmails.add(email);
          if (phoneKey) seenPhones.add(phoneKey);
          imported.push({ row: excelRow, name, email: rawEmail || email, student_code: studentCode });
        } catch (e) {
          errors.push({ row: excelRow, name, reason: e.message });
        }
      }

      res.json({
        imported, duplicates, errors,
        summary: { total: rows.length, imported: imported.length, duplicates: duplicates.length, errors: errors.length },
        message: imported.length + ' students imported'
          + (duplicates.length ? ', ' + duplicates.length + ' duplicates skipped' : '')
          + (errors.length ? ', ' + errors.length + ' rows with errors' : '')
      });
    } catch (e) { res.status(500).json({ error: e.message }); }
  }
);

// DELETE /students/:id — ADMIN ONLY. Hard-deletes one student record and every
// dependent row that hangs off it (attendance, submissions, certificates,
// installments, invoices, enrolments) because the FKs are NO ACTION, so the
// children must be removed first. If the underlying login account has no other
// student records left afterwards, that account (and its documents) is removed
// too. This is irreversible — the frontend gates it behind an admin-only button
// and a typed confirmation.
router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const id = req.params.id;
    const stu = await db.prepare('SELECT id, user_id FROM students WHERE id=?').get(id);
    if (!stu) return res.status(404).json({ error: 'Student not found' });

    for (const sql of [
      'DELETE FROM attendance WHERE student_id=?',
      'DELETE FROM submissions WHERE student_id=?',
      'DELETE FROM certificates WHERE student_id=?',
      'DELETE FROM installments WHERE student_id=?',
      'DELETE FROM invoices WHERE student_id=?',
      'DELETE FROM enrollments WHERE student_id=?'
    ]) { try { await db.prepare(sql).run(id); } catch (e) { /* optional/absent table — ignore */ } }

    await db.prepare('DELETE FROM students WHERE id=?').run(id);

    // Remove the login account only when this was the person's last record, so a
    // multi-course person keeps their account until the final course is deleted.
    if (stu.user_id) {
      const remaining = await db.prepare('SELECT COUNT(*) AS n FROM students WHERE user_id=?').get(stu.user_id);
      if (Number(remaining.n) === 0) {
        try { await db.prepare('DELETE FROM user_documents WHERE user_id=?').run(stu.user_id); } catch (e) {}
        try { await db.prepare("DELETE FROM users WHERE id=? AND role='student'").run(stu.user_id); } catch (e) {}
      }
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete student: ' + err.message });
  }
});

module.exports = router;

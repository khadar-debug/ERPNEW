const express = require('express');
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm, can, checkFieldEdits } = require('../middleware/perm');
const { trainerScope, inClause } = require('../middleware/trainer-scope');
const { centerScopeIds } = require('../middleware/center-scope');
const { getRoleSettings, createApprovalRequest } = require('../middleware/role-settings');
const { getAttendanceStats } = require('../lib/attendance-stats');
const { markDocumentSent, invoiceNumberSent } = require('../lib/doc-sends');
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
// See lib/paths.js — keeps the flat and nested copies of this file identical.
const { DOC_DIR } = require('../lib/paths');
const { todayIST } = require('../lib/ist');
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

// ── Why an Additional Discount was given ────────────────────────────────────────
// The amount was always recorded; the reason was not. So every place that can set a
// per-case discount now also captures WHY, and it is validated here rather than trusted
// from the client — the UI hides the note field unless 'other' is picked, but a hidden
// field is a courtesy, not a control.
//
// The stored value is a SLUG, not the dropdown's label. Storing "Online mode" would mean
// that rewording the dropdown later silently splits one category into two in every
// report, so the label lives in the UI and the database keeps a stable key.
const DISCOUNT_REASONS = {
  'online-mode': 'Online mode',
  'package-course': 'Package course',
  'hybrid-mode': 'Hybrid mode',
  'other': 'Other'
};

// Returns { reason, note } to store, or { error } to reject with 400.
//
// Rules, in the order they matter:
//   • no discount  → both NULL. A reason must not survive on an invoice whose discount
//                    was edited away, or the invoice would claim a concession it does
//                    not grant.
//   • discount > 0 → a reason is required. This is the whole point of the field.
//   • 'other'      → the note is required, because 'other' on its own says nothing.
//
// Labels are accepted as well as slugs ("Online mode" → 'online-mode') so a caller that
// posts what it displayed is not punished for it.
function resolveDiscountReason({ manualDisc, reason, note }) {
  const amount = Number(manualDisc) || 0;
  let key = String(reason == null ? '' : reason).trim().toLowerCase().replace(/[\s_]+/g, '-');
  const text = String(note == null ? '' : note).trim().slice(0, 300);
  if (!(amount > 0)) return { reason: null, note: null };
  if (!key) {
    return { error: 'Choose a reason for the additional discount. A discount without a recorded reason cannot be audited later.' };
  }
  if (!Object.prototype.hasOwnProperty.call(DISCOUNT_REASONS, key)) {
    return { error: `"${reason}" is not a valid additional-discount reason. Expected one of: ${Object.keys(DISCOUNT_REASONS).join(', ')}.` };
  }
  if (key === 'other' && !text) {
    return { error: 'Describe the reason for the additional discount. "Other" on its own does not record anything.' };
  }
  return { reason: key, note: key === 'other' ? text : (text || null) };
}

// ── students.total_fee is DERIVED, never accumulated ─────────────────────────────
// The fee columns on `students` (total_fee, base_fee, the two discounts, gst_amount)
// duplicate what the invoices already say. Keeping them by ADDING each new admission's
// figures onto the old ones is what let them drift: a fee that was typed in by hand or
// arrived via bulk-import has no invoice behind it, so the next real admission added a
// second, invoiced amount on top of it and total_fee ended up as the sum of both.
// Editing an invoice had the mirror problem — the invoice and schedule changed and these
// columns did not move at all.
//
// So they are recomputed from the invoices instead of being nudged. Call this after ANY
// change to a student's invoices or schedule; it is idempotent, so calling it twice is
// harmless and calling it "unnecessarily" is always safe.
//
// Only LIVE invoices count. A reissue leaves the superseded revision with is_cancelled=1
// and inserts the corrected one with the same number, so filtering out cancelled rows
// yields exactly one row per invoice number — the revision currently in force.
//
// fee_plan is a label for the shape of the schedule, so it is re-derived from the live
// installments. It is left ALONE when it already agrees with the row count, and when it
// is 'custom' or 'no-fee' (deliberately irregular — nothing to correct).
const _PLAN_COUNTS = { 'full': 1, 'lump-sum': 1, '3-installment': 3, '6-installment': 6 };

// Label the SHAPE of a schedule from its amounts alone.
//
// Extracted so that an INVOICE's fee_plan and a STUDENT's fee_plan are labelled by
// identical rules. The invoice's label is printed on the PDF and in the viewer directly
// above the schedule it describes ("Installment Schedule (3-installment)"), so a second
// copy of this rounding convention would eventually drift and the heading would start
// contradicting the rows underneath it.
function derivePlanFromAmounts(amounts) {
  const list = (amounts || []).map(a => Math.round(Number(a) || 0));
  if (!list.length) return null;
  if (list.length === 1) return 'full';
  const total = list.reduce((s, a) => s + a, 0);
  // Every schedule builder in this file gives the LAST slot the rounding remainder so the
  // schedule reconciles to the invoice — ₹25,000 over 3 is 8333/8333/8334, not three equal
  // slots. Testing for exact equality therefore labels a perfectly ordinary
  // 3-installment plan 'custom'. "Regular" has to mean what the builders actually
  // produce: round(total/n) in every slot, with the last one carrying the difference.
  const regular = n => {
    if (list.length !== n) return false;
    const each = Math.round(total / n);
    return list.every((a, i) => a === (i === n - 1 ? total - each * (n - 1) : each));
  };
  if (regular(_PLAN_COUNTS['3-installment'])) return '3-installment';
  if (regular(_PLAN_COUNTS['6-installment'])) return '6-installment';
  return 'custom';
}

// Validate a per-course fee split supplied by a client against the invoice it claims to
// describe. Returns { items } to save, or { error } to answer with 400.
//
// Edit Invoice lets an admin correct the fee beside each course, and those figures are the
// only place the new breakdown exists — a course's BILLED fee is not its master fee, so it
// cannot be looked up or recomputed. That makes this the one gate between a typed number and
// a stored breakdown, and every check below is a way the stored breakdown could otherwise
// end up contradicting the invoice printed from it:
//   * lines that do not add up to the base fee print a total the lines beneath it deny;
//   * a NaN fee (Math.round(Number(undefined))) would poison the sum silently;
//   * a renamed, added or dropped course would be a course change wearing a fee edit's
//     clothes — the course on an invoice is fixed, and correcting it has its own form.
// Extracted from the route so it can be executed by the test suite rather than read.
function validateCourseItems(courseItems, base, origItems) {
  if (!Array.isArray(courseItems) || !courseItems.length) {
    return { error: 'course_items must be a non-empty array of {name,fee}' };
  }
  const given = courseItems.map(it => ({
    name: String((it && it.name) || '').trim(),
    fee: Math.round(Number(it && it.fee))
  }));
  if (given.some(it => !it.name)) return { error: 'Every course line must have a name' };
  if (given.some(it => !Number.isFinite(it.fee) || it.fee < 0)) {
    return { error: 'A course fee cannot be negative or blank' };
  }
  const sum = given.reduce((s, it) => s + it.fee, 0);
  if (sum !== Math.round(Number(base) || 0)) {
    return { error: `Course fees add up to ${sum} but the invoice base fee is ${Math.round(Number(base) || 0)}` };
  }
  // Only comparable when the invoice being corrected had a readable split of its own. An
  // invoice with no stored items has no names to match and must still be correctable.
  if (Array.isArray(origItems) && origItems.length) {
    const key = list => list.map(it => String((it && it.name) || '').trim().toLowerCase()).sort().join('\u0000');
    if (key(given) !== key(origItems)) {
      return { error: 'The courses on a corrected invoice must match the invoice being corrected' };
    }
  }
  return { items: given };
}

// How many LIVE invoices this student holds. Selected alongside the student rows so the
// UI can mark a record that carries a fee with nothing billed against it — the state a
// student is deliberately left in when they are created with no Installment Plan (see
// skip_invoice in POST /), and the state a few older rows turn out to be in already.
//
// "Live" is the same predicate syncStudentFeesFromInvoices() aggregates over —
// COALESCE(is_cancelled,0)=0 — so the count and the fee columns can never disagree
// about which invoices exist. A voided invoice does not count as billed.
const LIVE_INVOICE_COUNT_SQL =
  `(SELECT COUNT(*) FROM invoices iv WHERE iv.student_id = s.id AND COALESCE(iv.is_cancelled,0)=0) AS live_invoice_count`;

async function syncStudentFeesFromInvoices(studentId) {
  if (!studentId) return null;
  const stu = await db.prepare('SELECT id, total_fee, fee_plan FROM students WHERE id=?').get(studentId);
  if (!stu) return null;

  const agg = await db.prepare(`SELECT COUNT(*) AS n,
      COALESCE(SUM(total),0) AS total, COALESCE(SUM(base_fee),0) AS base,
      COALESCE(SUM(center_discount_amount),0) AS cdisc,
      COALESCE(SUM(manual_discount_amount),0) AS mdisc,
      COALESCE(SUM(gst_amount),0) AS gst,
      MAX(gst_applied) AS gst_applied
    FROM invoices WHERE student_id=? AND COALESCE(is_cancelled,0)=0`).get(studentId);

  // A student with NO live invoice is not evidence that their fee is zero — no-fee
  // admissions and records that predate invoicing both look like this. Zeroing them
  // here would silently wipe a real figure, so leave the row untouched.
  if (!agg || Number(agg.n) === 0) return null;

  const inst = await db.prepare(`SELECT amount FROM installments
    WHERE student_id=? AND COALESCE(is_cancelled,0)=0 ORDER BY installment_number`).all(studentId);

  let plan = stu.fee_plan || null;
  const expected = _PLAN_COUNTS[plan];
  // A student created with no Installment Plan (skip_invoice in POST /) stores a blank
  // plan on purpose. The moment an invoice IS raised for them — "+ Add Invoice" — that
  // blank stops being the truth: there is now a real schedule, and the row would keep
  // reading '--' forever. So a blank plan is a plan to be ADOPTED from the schedule,
  // which is a different case from the one below (a plan that makes a FALSE claim about
  // the row count and needs relabelling). Both end in the same derivation.
  const planUnset = !String(stu.fee_plan || '').trim();
  const invTotal = Math.round(Number(agg.total) || 0);
  const schedTotal = inst.reduce((s, r) => s + Math.round(Number(r.amount) || 0), 0);
  // A schedule that does not add up to the invoice is itself unreliable — the known
  // cause is a voided payment whose reopened slot was never closed, leaving one
  // installment number present twice among the live rows. Deriving a plan from a row
  // count that includes a duplicate would just record a second wrong answer, so the
  // stored plan is left alone and the discrepancy stays visible.
  const schedTrustworthy = inst.length > 0 && schedTotal === invTotal;
  // Relabel when the stored plan makes a claim about the row count and that claim is now
  // false, or fill one in when there is no plan stored at all. 'custom'/'no-fee' DO have
  // a stored plan and no expected count, so they still stand untouched — the 22 records
  // on deliberately irregular schedules must not be rewritten.
  if (schedTrustworthy && (planUnset || (expected != null && expected !== inst.length))) {
    plan = derivePlanFromAmounts(inst.map(r => r.amount)) || plan;
  }

  await db.prepare(`UPDATE students SET total_fee=?, base_fee=?, center_discount_amount=?,
      manual_discount_amount=?, gst_amount=?, gst_applied=?, fee_plan=? WHERE id=?`)
    .run(Math.round(Number(agg.total) || 0), Math.round(Number(agg.base) || 0),
      Math.round(Number(agg.cdisc) || 0), Math.round(Number(agg.mdisc) || 0),
      Math.round(Number(agg.gst) || 0), Number(agg.gst_applied) ? 1 : 0, plan, studentId);

  return { total_fee: Math.round(Number(agg.total) || 0), fee_plan: plan, invoices: Number(agg.n) };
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
      rows = await db.prepare(`SELECT s.*, u.name, u.email as user_email, b.name as batch_name, c.name as course_name,
        ${LIVE_INVOICE_COUNT_SQL}
        FROM students s JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id LEFT JOIN courses c ON b.course_id=c.id
        WHERE u.email=?`).all(req.user.email);
    } else {
      const { batch_id, status } = req.query;
      let q = `SELECT s.*, u.name, u.email as user_email, b.name as batch_name, c.name as course_name,
        ctr.name as center_name,
        ${LIVE_INVOICE_COUNT_SQL}
        FROM students s JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id
        LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN centers ctr ON s.center_id=ctr.id
        WHERE 1=1`;
      const params = [];
      // Who is in this batch — asked by the attendance marking screen.
      //
      // students.batch_id holds ONE batch, the first a student was put in, and it is
      // never rewritten when they join another. Enrolments live in the enrollments
      // table. Filtering on the column alone therefore answered "whose FIRST batch is
      // this" rather than "who is in this batch", and everyone added to a second batch
      // silently vanished from the roster: batch 25 listed 4 of its 7 students, so
      // Soni, Tharun and Gireesh could not be marked present or absent at all.
      //
      // Both sources are read because neither is complete on its own. The column still
      // carries students whose enrolments predate the enrollments table, so dropping it
      // would lose them; the table carries everyone since.
      if (batch_id) {
        q += ` AND (s.batch_id=? OR EXISTS (SELECT 1 FROM enrollments e_b
                 WHERE e_b.student_id=s.id AND e_b.batch_id=? AND e_b.status='active'))`;
        params.push(batch_id, batch_id);
      }
      if (status)   { q += ' AND s.status=?';   params.push(status); }
      if (req.user.role === 'trainer') {
        const scope = await trainerScope(req.user.id);
        const scopeIds = inClause(scope ? scope.batchIds : []);
        // Enrolment-aware for the same reason, and it has to be or the filter above
        // achieves nothing: a trainer asking for their own batch would still lose any
        // student whose stored batch_id names a batch somebody else teaches. This
        // widens nothing — it admits a student only if they are actively enrolled in a
        // batch this trainer already teaches.
        q += ` AND (s.batch_id IN (${scopeIds}) OR EXISTS (SELECT 1 FROM enrollments e_s
                 WHERE e_s.student_id=s.id AND e_s.status='active'
                   AND e_s.batch_id IN (${scopeIds})))`;
      }
      const centerIds = await centerScopeIds(req.user);
      if (centerIds) { q += ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
      q += ' ORDER BY u.name';
      rows = await db.prepare(q).all(...params);
    }
    const result = [];
    // Attendance is counted per batch, so a roster has to report the percentage for the
    // batch that was asked about. Using s.batch_id would have shown a multi-batch
    // student their FIRST batch's figure while they sat in a list for another one —
    // two different students on the same screen silently measured against different
    // batches. Without a batch_id the caller wants the student overall, so the stored
    // column stays right for that case.
    const pctBatch = req.user.role !== 'student' && req.query.batch_id
      ? Number(req.query.batch_id) : null;
    for (const s of rows) result.push({ ...s, ...(await getAttPct(s.id, pctBatch || s.batch_id)) });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/lookup-identity?email=&phone=&exclude_student_id=
//
// "Does this email or phone already belong to somebody?" — asked by New Admission,
// Convert Lead → Admission and Add/Edit Student BEFORE they submit, so the admin finds
// out while the form is still open instead of after an invoice has been raised.
//
// MUST stay above GET /:id. Express matches in order and '/:id' would swallow
// 'lookup-identity' (parseInt gives NaN, the query returns nothing, and the caller
// would silently conclude there is no clash — a duplicate check that always passes).
//
// email and phone are reported SEPARATELY because they mean different things here:
//   email — the login. users.email is UNIQUE, so a match is always the same account.
//           Two student rows on one email is how a returning person gets a second
//           course, so the caller decides whether that is intended; this route only
//           reports it.
//   phone — no constraint, and legitimately shared. Siblings enrol on one parent's
//           number. A match is worth showing, never worth blocking on its own.
router.get('/lookup-identity', requirePerm('view_students'), async (req, res) => {
  try {
    const email = String(req.query.email || '').trim();
    const phone = String(req.query.phone || '').replace(/\D/g, '').slice(-10);
    const excludeId = parseInt(req.query.exclude_student_id || '0') || 0;
    const shape = `s.id AS student_id, s.student_code, u.name, u.email, s.phone, s.status`;

    // Editing a student excludes that student's whole ACCOUNT, not just the one row.
    //
    // Excluding only the row id looks equivalent and is not. One users row can own several
    // students rows — POST /students creates a second one for a returning person whose
    // email matches, and Vishal Prajapati really does sit on two (26 VI2607013 and
    // 36 VI2608023, both on user 600). Excluding just the row being edited leaves the
    // sibling row visible, so opening either Vishal and pressing Save would report "that
    // email is already registered to Vishal Prajapati" and refuse. That is the batch
    // assignment bug over again: an edit made impossible by a check written for creates.
    const excludeUserId = excludeId
      ? ((await db.prepare('SELECT user_id FROM students WHERE id=?').get(excludeId)) || {}).user_id || 0
      : 0;

    let email_match = null;
    if (email) {
      // findUserByEmail(), not a bare LOWER(email)=LOWER(?), so this agrees with what
      // the POST below will actually do. Gmail treats dots and +tags as one mailbox, so
      // "vishal.ds.rymec@" and "vishaldsrymec@" are the same inbox and the same person.
      // A stricter comparison here would report "no clash" and then POST would reuse the
      // account anyway — the check has to model the behaviour it is warning about.
      const u = await findUserByEmail(email);
      if (u && u.id === excludeUserId) {
        // The address belongs to the very student being edited. Not a clash.
        email_match = null;
      } else if (u) {
        email_match = await db.prepare(
          `SELECT ${shape} FROM students s JOIN users u ON s.user_id=u.id
           WHERE s.user_id=? AND s.id<>? ORDER BY s.id ASC LIMIT 1`).get(u.id, excludeId);
        // The address is registered but has no student record behind it — a staff or
        // admin login. Reusing it would hand a student account to an employee.
        if (!email_match) {
          const owner = await db.prepare('SELECT id,name,email,role FROM users WHERE id=?').get(u.id);
          if (owner && owner.role !== 'student') {
            email_match = { student_id: null, student_code: null, name: owner.name,
              email: owner.email, phone: null, status: null, non_student_role: owner.role };
          }
        }
      }
    }

    // Compared as bare digits on BOTH sides, so a stored "+91 98765 43210" still matches
    // a typed "9876543210". Excluded by account for the same reason as the email above.
    const phone_matches = phone
      ? await db.prepare(
          `SELECT ${shape} FROM students s JOIN users u ON s.user_id=u.id
           WHERE REGEXP_REPLACE(COALESCE(s.phone,''), '[^0-9]', '', 'g') = ?
             AND s.id <> ? AND COALESCE(s.user_id,0) <> ?
           ORDER BY s.id ASC LIMIT 5`).all(phone, excludeId, excludeUserId)
      : [];

    res.json({ email_match: email_match || null, phone_matches: phone_matches || [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Would these batches put one student in two classes at the same moment?
//
// Multi-batch students are legitimate, so this reports rather than forbids — the form
// asks for confirmation and saves anyway if the answer is yes. Someone attending half
// a session, or a batch about to be re-dated, is a real situation the ERP has to be
// able to record.
//
// Compared on SESSIONS, never on batches.time_slot. That column is a min/max across a
// batch's modules, finished ones included, so it is wider than any class actually is:
// batch 13 advertises 11:00-14:00 while its live sessions run 12:00-14:00. Checking the
// column would invent clashes for students whose real timetable is clear.
//
// Three exclusions, each deliberate. Completed batches are already over and cannot
// collide with anything. Dates before today have happened, and a warning nobody can act
// on is a warning people learn to click through. Cancelled and suspended sessions are
// not being taught. Touching slots are left alone too: '<' on both sides means
// 10:00-12:00 and 12:00-14:00 pass, which is the shape of the centre's own back-to-back
// scheduling and not something to nag about.
//
// Defined above /:id — Express matches in order, and this path would otherwise be read
// as a student id.
router.get('/batch-clashes', requirePerm('view_students'), async (req, res) => {
  try {
    const ids = [...new Set(String(req.query.batch_ids || '').split(',')
      .map(n => parseInt(n) || 0).filter(Boolean))];
    // One batch cannot clash with itself, so there is nothing to look up.
    if (ids.length < 2) return res.json({ clashes: [] });
    const ph = ids.map(() => '?').join(',');
    const rows = await db.prepare(
      `SELECT s1.batch_id AS a_id, b1.name AS a_name, s1.start_time AS a_start, s1.end_time AS a_end,
              s2.batch_id AS b_id, b2.name AS b_name, s2.start_time AS b_start, s2.end_time AS b_end,
              s1.date AS date
         FROM sessions s1
         JOIN sessions s2 ON s2.date = s1.date AND s2.batch_id > s1.batch_id
         JOIN batches b1 ON b1.id = s1.batch_id
         JOIN batches b2 ON b2.id = s2.batch_id
        WHERE s1.batch_id IN (${ph}) AND s2.batch_id IN (${ph})
          AND COALESCE(b1.status,'') <> 'completed' AND COALESCE(b2.status,'') <> 'completed'
          AND COALESCE(s1.status,'') NOT IN ('cancelled','suspended')
          AND COALESCE(s2.status,'') NOT IN ('cancelled','suspended')
          AND s1.date >= ?
          AND s1.start_time IS NOT NULL AND s1.end_time IS NOT NULL
          AND s2.start_time IS NOT NULL AND s2.end_time IS NOT NULL
          AND s1.start_time < s2.end_time AND s2.start_time < s1.end_time
        ORDER BY s1.date`).all(...ids, ...ids, todayIST());
    // Collapsed to one entry per batch PAIR. A clash usually repeats every class day,
    // and listing 40 dates would bury the one fact that matters: which two batches.
    //
    // overlap_start/overlap_end are the hours actually lost — the later of the two
    // starts to the earlier of the two ends. Two batches can both read "10:00-12:00"
    // and collide for the full two hours, or read "11:00-13:00" and "12:00-14:00" and
    // collide for one. The message says which, so the reader can judge it instead of
    // being told only that something overlaps.
    //
    // A pair's sessions need not keep the same hours every day, so the WIDEST overlap
    // is kept and times_vary records that the rest are shorter. Reporting the worst day
    // cannot understate the problem.
    const mins = t => { const [h, m] = String(t).split(':'); return (parseInt(h) || 0) * 60 + (parseInt(m) || 0); };
    const byPair = new Map();
    for (const r of rows) {
      const key = r.a_id + '-' + r.b_id;
      let p = byPair.get(key);
      if (!p) {
        p = { a_id: r.a_id, a_name: r.a_name, a_time: r.a_start + '-' + r.a_end,
              b_id: r.b_id, b_name: r.b_name, b_time: r.b_start + '-' + r.b_end,
              overlap_start: null, overlap_end: null, overlap_minutes: 0, times_vary: false,
              dates: 0, first_date: r.date, last_date: r.date };
        byPair.set(key, p);
      }
      p.dates++;
      if (r.date < p.first_date) p.first_date = r.date;
      if (r.date > p.last_date) p.last_date = r.date;
      const oStart = r.a_start > r.b_start ? r.a_start : r.b_start;
      const oEnd = r.a_end < r.b_end ? r.a_end : r.b_end;
      const oMin = mins(oEnd) - mins(oStart);
      if (p.overlap_start !== null && (p.a_time !== r.a_start + '-' + r.a_end
          || p.b_time !== r.b_start + '-' + r.b_end)) p.times_vary = true;
      if (oMin > p.overlap_minutes) {
        p.overlap_minutes = oMin; p.overlap_start = oStart; p.overlap_end = oEnd;
        p.a_time = r.a_start + '-' + r.a_end; p.b_time = r.b_start + '-' + r.b_end;
      }
    }
    res.json({ clashes: [...byPair.values()] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const s = await db.prepare(`SELECT s.*, u.name, u.email as user_email, b.name as batch_name, c.name as course_name, ctr.name as center_name,
      ${LIVE_INVOICE_COUNT_SQL}
      FROM students s JOIN users u ON s.user_id=u.id LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN centers ctr ON s.center_id=ctr.id WHERE s.id=?`).get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Student not found' });
    // invoice_number = the invoice this installment is linked to, so the UI can open
    // the right one for students holding several invoices (NULL for unlinked legacy rows).
    const installments = await db.prepare(
      `SELECT i.*, (SELECT invoice_number FROM invoices WHERE id = i.invoice_id) AS invoice_number
       FROM installments i WHERE i.student_id=? ORDER BY i.installment_number`).all(s.id);
    const attendance = await db.prepare(`SELECT a.*, sess.date, sess.session_number,
      COALESCE(sess.topic_covered, sess.planned_topic) as topic_covered FROM attendance a
      JOIN sessions sess ON a.session_id=sess.id WHERE a.student_id=? ORDER BY sess.date DESC LIMIT 10`).all(s.id);
    let invoices = [];
    try {
      invoices = await db.prepare(
        // number_sent, not first_sent_at, is what the UI must key off: once ANY revision of
        // this number has reached the customer, every revision of it is an issued document.
        // Both are returned — the row stamp says which revision they actually hold.
        `SELECT inv.id, inv.revision, inv.invoice_number, inv.invoice_date, inv.total, inv.course_name,
                inv.course_items, inv.is_cancelled, inv.cancelled_reason, inv.cancelled_at,
                inv.cancels_invoice_id,
                inv.first_sent_at, inv.first_sent_to, inv.last_sent_at, inv.send_count,
                EXISTS (SELECT 1 FROM invoices x
                         WHERE x.invoice_number = inv.invoice_number
                           AND x.first_sent_at IS NOT NULL) AS number_sent
           FROM invoices inv WHERE inv.student_id=? ORDER BY inv.id DESC`
      ).all(s.id);
    } catch (e) { invoices = []; }
    // Real enrolled course comes from the admission invoice (the batch is not a
    // reliable course indicator). Fall back to the batch's course name.
    let enrolled_course = s.course_name || null;
    if (invoices.length && invoices[0].course_name) enrolled_course = invoices[0].course_name;
    // A student can sit in SEVERAL batches at once. Only students.batch_id — a single
    // legacy column — is joined above, so every profile screen could show just one
    // batch even when `enrollments` held two, and the extras looked lost. Return the
    // live set as well; batch_id/batch_name stay exactly as they were for callers
    // that read them.
    //
    // The primary is always element 0, even when it has no `enrollments` row (legacy
    // records carry a batch_id without one). That keeps this list a SUPERSET of what
    // the old single-batch display showed, so nothing can disappear from a profile.
    // Only 'active' enrolments join it — a 'transferred' row is a past batch, and
    // showing it would read as a current one.
    //
    // course_name is carried alongside each batch (added for the per-course "View
    // Sessions" buttons): a profile can hold three batches and the batch CODE alone
    // — PICS-2026-007 — does not tell the reader which course it is. It is an extra
    // field on each element; existing readers of batch_id/batch_name are untouched.
    const activeEnr = await db.prepare(
      `SELECT e.batch_id, b.name AS batch_name, c.name AS course_name, e.status
         FROM enrollments e
         LEFT JOIN batches b ON b.id = e.batch_id
         LEFT JOIN courses c ON c.id = b.course_id
        WHERE e.student_id = ? AND e.status = 'active'
        ORDER BY e.id`).all(s.id);
    const enrolled_batches = [];
    if (s.batch_id) enrolled_batches.push({ batch_id: s.batch_id, batch_name: s.batch_name, course_name: s.course_name, status: 'active', primary: true });
    for (const e of activeEnr) {
      if (Number(e.batch_id) === Number(s.batch_id)) continue;
      enrolled_batches.push({ batch_id: e.batch_id, batch_name: e.batch_name, course_name: e.course_name, status: e.status, primary: false });
    }
    res.json({ ...s, ...(await getAttPct(s.id, s.batch_id)), installments, invoices, recent_attendance: attendance, enrolled_course, enrolled_batches });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/:id/sessions?batch_id=N — every session of ONE batch, tagged with
// what this student did in it. Backs the "View All Sessions" button on each course
// card in the student profile.
//
// WHY THIS EXISTS RATHER THAN REUSING /attendance/breakdown
// That endpoint answers a different question: it feeds the present%/absent% figures,
// so it stops at today and calls any session without a 'present' row an absence. Both
// are right for a percentage and wrong for a session list — a class scheduled for next
// week is not an absence, and neither is one the trainer never marked. Widening it
// would change the percentages shown everywhere else, so this is kept separate.
//
// WHY batch_id IS REQUIRED
// The profile shows one card per course, and a student can hold several at once. The
// old "Recent Attendance" table was read with WHERE student_id = ? alone, so every card
// showed the same student-wide rows regardless of which course it described. Scoping on
// the batch is the whole point of this route; without it the list means nothing.
router.get('/:id/sessions', async (req, res) => {
  try {
    const studentId = Number(req.params.id);
    const batchId = Number(req.query.batch_id);
    if (!studentId || !batchId) return res.status(400).json({ error: 'student_id and batch_id are required' });

    // A student may only read their own record. Staff roles are already filtered by
    // the batch they ask for, and this route exposes nothing a profile does not.
    if (req.user.role === 'student') {
      const own = await db.prepare('SELECT id FROM students WHERE user_id = ?').all(req.user.id);
      if (!own.some(r => Number(r.id) === studentId)) {
        return res.status(403).json({ error: 'You can only view your own sessions.' });
      }
    }

    const batch = await db.prepare(
      `SELECT b.id, b.name, c.name AS course_name
         FROM batches b LEFT JOIN courses c ON c.id = b.course_id
        WHERE b.id = ?`).get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    // The student must actually belong to this batch. Without this, any valid
    // student/batch pairing returns the whole schedule with every row falling through
    // to 'unmarked' — a list of 41 classes the student was never in, reading exactly
    // like 41 they failed to attend. Refusing is the only honest answer.
    //
    // ANY enrollment row counts, not just status='active': a transferred student really
    // did sit in that batch, and their record of it should not vanish when they move.
    // students.batch_id is checked too because legacy records carry it without an
    // `enrollments` row (same reason GET /students/:id treats it as the primary).
    const link = await db.prepare(
      `SELECT 1 AS ok FROM enrollments WHERE student_id = ? AND batch_id = ?
        UNION ALL
       SELECT 1 FROM students WHERE id = ? AND batch_id = ?
        LIMIT 1`).get(studentId, batchId, studentId, batchId);
    if (!link) return res.status(404).json({ error: 'This student is not enrolled in that batch.' });

    const sessions = await db.prepare(
      `SELECT s.id, s.session_number, s.date, s.start_time, s.end_time, s.status AS session_status,
              COALESCE(s.topic_covered, s.planned_topic) AS topic,
              sm.title AS module_title,
              COALESCE(u.name, ub.name) AS trainer_name
         FROM sessions s
         LEFT JOIN syllabus_modules sm ON sm.id = s.module_id
         LEFT JOIN trainers t  ON t.id  = s.trainer_id
         LEFT JOIN users    u  ON u.id  = t.user_id
         LEFT JOIN batches  b  ON b.id  = s.batch_id
         LEFT JOIN trainers tb ON tb.id = b.trainer_id
         LEFT JOIN users    ub ON ub.id = tb.user_id
        WHERE s.batch_id = ?
        ORDER BY s.date, s.start_time, s.session_number`).all(batchId);

    // One lookup rather than a correlated subquery per session: a batch can run to
    // ~90 sessions and this is rendered inside a modal the user is waiting on.
    const attRows = await db.prepare(
      'SELECT session_id, status FROM attendance WHERE student_id = ? AND batch_id = ?'
    ).all(studentId, batchId);
    const marked = new Map(attRows.map(r => [Number(r.session_id), String(r.status || '')]));

    const today = todayIST();
    const rows = sessions.map(s => {
      const own = marked.get(Number(s.id));
      // Four distinct outcomes, deliberately NOT collapsed into present/absent:
      //   upcoming   — hasn't happened yet, nobody could have attended
      //   present/absent — a trainer actually recorded this student
      //   unmarked   — the session has passed and nobody recorded anything. This is a
      //                 gap in the register, not a judgement about the student, and
      //                 showing it as "Absent" has historically read as one.
      let attendance_status;
      if (own) attendance_status = own;
      else if (String(s.date) > today) attendance_status = 'upcoming';
      else attendance_status = 'unmarked';
      return { ...s, attendance_status };
    });

    const summary = rows.reduce((acc, r) => {
      acc.total++;
      acc[r.attendance_status] = (acc[r.attendance_status] || 0) + 1;
      return acc;
    }, { total: 0 });

    res.json({ batch: { id: batch.id, name: batch.name, course_name: batch.course_name }, summary, sessions: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Admission save. Gated by the "Add Students" checkbox (create_students) in the
// User Roles matrix, with the two original rules kept as fallbacks so existing
// flows don't break: "Edit Student Records" (edit_records) still passes, and —
// because admissions are converted from enquiries — so does anyone whose role has
// BOTH "Edit" and "Update" on Leads & Enquiry (edit_leads + update_leads). That
// last rule is what lets Telecallers admit students without student-records
// permissions. Admins always pass.
async function canSaveAdmission(req, res, next) {
  try {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (req.user.role === 'admin') return next();
    const role = req.user.role;
    const [createStudents, editRecords, editLeads, updateLeads] = await Promise.all([
      can(role, 'create_students'),
      can(role, 'edit_records'),
      can(role, 'edit_leads'),
      can(role, 'update_leads')
    ]);
    if (createStudents || editRecords || (editLeads && updateLeads)) return next();
    return res.status(403).json({
      error: 'Your role needs "Add Students", or "Edit Student Records", or both "Edit" and "Update" on Leads & Enquiry, to save an admission.'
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
  // Phone: a 10-digit Indian mobile, and stored as bare digits.
  //
  // customSanitizer runs BEFORE the check, so "+91 98765 43210", "098765 43210" and
  // "98765-43210" are all accepted and all land in the column as "9876543210". That
  // matters more than it looks: every one of the 29 phone numbers already in students
  // is exactly 10 bare digits, and the duplicate lookup above compares digits. One row
  // stored as "+919876543210" would never match its own twin typed without the prefix,
  // so the check would quietly stop finding duplicates for that person.
  //
  // The leading digit is pinned to 6-9 because that is what an Indian mobile is. A
  // landline or a truncated number typed by mistake gets caught here rather than
  // becoming an unreachable contact nobody notices until a payment reminder bounces.
  body('phone').optional({ nullable: true, checkFalsy: true })
    .customSanitizer(v => String(v || '').replace(/\D/g, '').replace(/^(?:91|0)(?=\d{10}$)/, ''))
    .matches(/^[6-9]\d{9}$/).withMessage('Phone must be a 10-digit Indian mobile number starting with 6, 7, 8 or 9'),
  body('parent_phone').optional({ nullable: true, checkFalsy: true })
    .customSanitizer(v => String(v || '').replace(/\D/g, '').replace(/^(?:91|0)(?=\d{10}$)/, ''))
    .matches(/^[6-9]\d{9}$/).withMessage('Parent phone must be a 10-digit Indian mobile number starting with 6, 7, 8 or 9'),
  // nullable/checkFalsy: the Add Student form sends total_fee:null when the fee box is
  // left blank (student created without a course/fee, billed later via "+ Add Invoice").
  // Plain .optional() only skips undefined, so null used to fail isFloat and block the
  // save with "Fee must be a positive number" even though a fee is not required here.
  body('total_fee').optional({ nullable: true, checkFalsy: true }).isFloat({ min: 0 }).withMessage('Fee must be a positive number'),
  async (req, res) => {
  if (!validate(req, res)) return;
  try {
    let { name, email, phone, batch_id, batch_ids, center_id, total_fee, fee_plan, admission_date, parent_phone, address,
      base_fee, manual_discount, manual_discount_type, gst_applied, course_name, course_items, custom_installments,
      manual_discount_reason, manual_discount_note,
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

    // Why the additional discount was given. Checked BEFORE the student row is written so
    // a missing reason cannot leave a half-created admission behind.
    const discReason = resolveDiscountReason({
      manualDisc: feeBreakup.manualDisc,
      reason: manual_discount_reason, note: manual_discount_note
    });
    if (discReason.error) return res.status(400).json({ error: discReason.error });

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
    // Whether the admin supplied a REAL email (vs. one we auto-generate below). Nothing
    // is emailed from here any more, but the answer is reported back so the UI can say
    // up front whether "Send Login Credentials" would reach anyone: an auto-generated
    // @rooman.local address is a valid login with no inbox behind it.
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
    const admDate = admission_date || todayIST();
    // ── Creating a student with NO invoice ────────────────────────────────────────
    // Leaving the Installment Plan blank used to fall straight through to
    // '3-installment' here, so a student nobody had decided a plan for silently
    // acquired a three-slot schedule — and an invoice built on that unchosen plan,
    // because the invoice block below is gated on the FEE, not on the plan. The
    // admin saw no warning either way.
    //
    // skip_invoice is the admin answering the form's new warning ("no invoice will
    // be raised for this student") with Yes. NOTHING else sends it — not the
    // Admissions form, not bulk import, not the API — so every existing caller
    // keeps the old default exactly as it was.
    //
    // When it is set the plan is stored BLANK, which is also what makes the record
    // findable afterwards as "fee recorded, not yet billed"; the installment loop
    // and the invoice block below both stand down, and the fee sync at the end
    // never runs, so the typed Total Fee stays on the row untouched.
    //
    // The way back is "+ Add Invoice" on the profile (POST /:id/course-invoice),
    // which takes the plan from its own form and re-derives the fee columns from
    // the invoices. A blank plan here is a pause, not a dead end.
    const skipInvoice = req.body.skip_invoice === true || req.body.skip_invoice === 'true';
    const plan = skipInvoice ? '' : (fee_plan || '3-installment');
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
      // Keep the primary batch/centre if one is already set (the new batch is still
      // linked via the enrollments row below).
      //
      // The fee columns are deliberately NOT touched here. They used to be accumulated
      // (total_fee = total_fee + this admission's total), which is what produced the
      // drift: where the existing total_fee came from bulk-import or a typed-in figure
      // it had no invoice behind it, so adding a second, invoiced amount left the row
      // holding the sum of one real and one phantom fee. They are recomputed from the
      // invoices by syncStudentFeesFromInvoices() once this admission's invoice exists.
      await db.prepare(`UPDATE students SET
          batch_id = COALESCE(batch_id, ?),
          center_id = COALESCE(center_id, ?)
        WHERE id = ?`).run(batch_id||null, center_id||null, stuId);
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
    // A skip-invoice admission raises no invoice, and the invoice row is the ONLY
    // place a course selection normally gets written — so without this the selected
    // courses simply vanished: the profile showed the summed Total Fee with no course
    // names, and "+ Add Invoice" had nothing to offer but a blank picker. Remember
    // them on the student row instead; POST /:id/course-invoice removes each entry
    // as its invoice is raised.
    if (skipInvoice) {
      let pending = [];
      if (Array.isArray(course_items) && course_items.length) {
        pending = course_items
          .map(it => ({ name: String((it && it.name) || '').trim(), fee: Math.round(Number(it && it.fee) || 0) }))
          .filter(p => p.name);
      } else if (course_name) {
        // Older/simpler callers send only the glued name ("A + B") — keep the names,
        // fee unknown (the Add Invoice modal pre-fills it from the courses master).
        pending = String(course_name).split(' + ').map(n => n.trim()).filter(Boolean)
          .map(n => ({ name: n, fee: 0 }));
      }
      if (pending.length) {
        // Returning person: merge with whatever is already waiting on their record,
        // never duplicate a name.
        let cur = [];
        if (priorStudent && priorStudent.pending_course_items) {
          try { const p = JSON.parse(priorStudent.pending_course_items); if (Array.isArray(p)) cur = p; } catch (e) { /* unreadable — start fresh */ }
        }
        const seen = new Set(cur.map(p => String((p && p.name) || '').trim().toLowerCase()));
        for (const p of pending) {
          const k = p.name.toLowerCase();
          if (!seen.has(k)) { cur.push(p); seen.add(k); }
        }
        await db.prepare('UPDATE students SET pending_course_items=? WHERE id=?').run(JSON.stringify(cur), stuId);
      }
    }
    // Auto-generate installments based on fee_plan (built from the NET payable in total_fee)
    // `plan` is falsy ONLY on the deliberate skip_invoice path above — an unbilled
    // student must not get a schedule, because a schedule with no invoice behind it is
    // the drift syncStudentFeesFromInvoices() exists to prevent.
    const createdInstIds = [];
    if (total_fee && plan && plan !== 'no-fee') {
      const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status) VALUES (?,?,?,?,?)');
      // When reusing an existing student, continue numbering after their current
      // schedule so a new course's installments never collide with earlier ones.
      const startNum = reusedStudent
        ? Number((await db.prepare('SELECT COALESCE(MAX(installment_number),0) AS n FROM installments WHERE student_id=?').get(stuId)).n)
        : 0;
      // Explicit schedule from the client: honour the exact, possibly-unequal rows.
      // Originally custom-plan-only; now the form previews the schedule for EVERY plan
      // and lets the admin edit amounts/dates before saving, so any plan may arrive
      // with explicit rows. Presets sent WITHOUT rows (older clients, other callers)
      // still fall through to the derived split below — behaviour unchanged for them.
      const cleanCustom = Array.isArray(custom_installments)
        ? custom_installments
            .map((r, i) => ({
              amount: Math.round(Number(r && r.amount) || 0),
              due: (r && r.due_date) ? String(r.due_date).slice(0, 10) : null
            }))
            .filter(r => r.amount > 0)
        : [];
      if (cleanCustom.length) {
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
    // Raise an invoice for this admission (only when a fee was actually charged, and
    // never when the admin explicitly chose to create the student unbilled)
    let invoice = null;
    if (!skipInvoice && feeBreakup.base > 0) {
      const invNo = await nextInvoiceNumber();
      const due = new Date(admDate); due.setDate(due.getDate() + 7);
      const dueDate = due.toISOString().slice(0, 10);
      const invRes = await db.prepare(
        `INSERT INTO invoices (invoice_number,student_id,center_id,course_name,course_items,base_fee,
          center_discount_amount,manual_discount_amount,manual_discount_reason,manual_discount_note,
          discount_total,taxable_amount,
          gst_applied,gst_amount,total,fee_plan,invoice_date,due_date)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(invNo, stuId, center_id||null, course_name||null, courseItemsJson, feeBreakup.base,
        feeBreakup.centerDisc, feeBreakup.manualDisc, discReason.reason, discReason.note,
        feeBreakup.discTotal, feeBreakup.taxable,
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
    // Bring the admission's fee columns in line with the invoices now that this
    // admission's invoice exists. For a brand-new student this simply confirms what the
    // INSERT above already wrote; for a RETURNING one it replaces the old additive
    // accumulation with the true sum across all their live invoices.
    if (invoice) await syncStudentFeesFromInvoices(stuId);
    // NO automatic email. Saving an admission — typed in directly or converted from a
    // lead — used to fire the welcome-credentials mail to the student and the guardian
    // the instant the row was written. It no longer sends anything, and neither does
    // the invoice/receipt path (see the frontend's saveAdmissionAPI, and
    // POST /students/email-docs). Every message to a customer is now an explicit act:
    // the admin opens the student's profile and presses "Send Login Credentials",
    // "Email Invoice" or "Email Receipt".
    //
    // WHY: an admission is frequently saved half-right — wrong email, wrong fee, wrong
    // course — and corrected minutes later. Auto-sending made every one of those
    // mistakes visible to the customer instantly and irreversibly. Nothing here is
    // lost: `email` below is the login, and POST /:id/send-credentials sends it
    // whenever the admin decides the record is right.
    res.status(201).json({ id: stuId, student_code: code, email, invoice, fee_breakup: feeBreakup, reused: reusedStudent,
      // Reported back so the UI can say plainly that nothing was billed, instead of
      // showing the usual "invoice raised" toast for a record that has no invoice.
      invoice_skipped: skipInvoice,
      emails_sent: false, has_real_email: realEmailProvided,
      message: skipInvoice
        ? 'Student added without an invoice. No installment plan was set and nothing has been billed — use "+ Add Invoice" on the profile when the plan is decided.'
        : reusedStudent
        ? 'Course added to existing student ' + code + '. A new invoice was raised. No email was sent.'
        : 'Student added. Default password: student123. No email was sent — use Send Login Credentials on the profile.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Unapplied credit helpers ──────────────────────────────────────────────────
//
// A student's money is "stranded" when a PAID receipt sits on an invoice whose
// NUMBER is fully cancelled AND no live invoice's chain reaches it (fresh-number
// reissues linked via cancels_invoice_id DO reach it — those already count).
// Such receipts can be journaled to a new invoice via invoice_credits. The
// receipt row itself is never touched: invoice_id, status, receipt_number all
// stay exactly as issued. Dropping the invoice_credits rows restores the world.

// Every invoice id whose money already counts toward SOME live invoice of this
// student: for each live invoice number, walk its full chain (all revisions of
// the number + cancels_invoice_id ancestors, recursively) — same walk as the
// invoice GET below. Receipts on any of these ids are NOT available as credit.
async function studentLiveChainIds(studentId) {
  const live = await db.prepare(
    `SELECT DISTINCT invoice_number FROM invoices WHERE student_id=? AND COALESCE(is_cancelled,0)=0`
  ).all(studentId);
  const ids = new Set();
  const seen = new Set();
  const queue = live.map(r => r.invoice_number);
  let guard = 0;
  while (queue.length && guard++ < 200) {
    const num = queue.shift();
    if (num == null || seen.has(num)) continue;
    seen.add(num);
    const rows = await db.prepare('SELECT id, cancels_invoice_id FROM invoices WHERE student_id=? AND invoice_number=?').all(studentId, num);
    for (const r of rows) {
      ids.add(Number(r.id));
      if (r.cancels_invoice_id != null) {
        ids.add(Number(r.cancels_invoice_id));
        const parent = await db.prepare('SELECT invoice_number FROM invoices WHERE id=?').get(r.cancels_invoice_id);
        if (parent && parent.invoice_number) queue.push(parent.invoice_number);
      }
    }
  }
  return ids;
}

// Valid paid receipts of this student whose money currently counts NOWHERE live:
// linked to an invoice (legacy NULL rows are excluded — they already count toward
// every chain by design), not on any live chain, and not already journaled to a
// target invoice whose NUMBER is still live. A credit journaled to a target that
// was later fully cancelled is simply ignored here — the receipt becomes
// available again automatically, no cleanup needed.
async function unappliedCredits(studentId) {
  const liveChain = await studentLiveChainIds(studentId);
  const rows = await db.prepare(
    `SELECT i.id AS installment_id, i.receipt_number, i.amount, i.paid_date, i.invoice_id,
            (SELECT invoice_number FROM invoices WHERE id = i.invoice_id) AS source_invoice
       FROM installments i
      WHERE i.student_id=? AND i.status='paid' AND COALESCE(i.is_cancelled,0)=0
        AND i.invoice_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM invoice_credits ic
            JOIN invoices ti ON ti.id = ic.target_invoice_id
           WHERE ic.source_installment_id = i.id
             AND EXISTS (SELECT 1 FROM invoices lv
                          WHERE lv.invoice_number = ti.invoice_number
                            AND COALESCE(lv.is_cancelled,0)=0))
      ORDER BY i.paid_date, i.id`
  ).all(studentId);
  return rows.filter(r => !liveChain.has(Number(r.invoice_id)));
}

// Journal rows whose target lies in the given chain, with source receipt details.
// Only credits whose target NUMBER is still live count — mirrors unappliedCredits.
async function creditsAppliedToChain(studentId, chainIdsArr) {
  if (!chainIdsArr.length) return [];
  const list = chainIdsArr.map(Number).join(',');
  return await db.prepare(
    `SELECT ic.id, ic.amount, ic.applied_at, ic.source_installment_id,
            i.receipt_number, i.paid_date,
            (SELECT invoice_number FROM invoices WHERE id = i.invoice_id) AS source_invoice
       FROM invoice_credits ic
       JOIN installments i ON i.id = ic.source_installment_id
            AND i.status='paid' AND COALESCE(i.is_cancelled,0)=0
       JOIN invoices ti ON ti.id = ic.target_invoice_id
      WHERE ic.student_id=? AND ic.target_invoice_id IN (${list})
        AND EXISTS (SELECT 1 FROM invoices lv
                     WHERE lv.invoice_number = ti.invoice_number
                       AND COALESCE(lv.is_cancelled,0)=0)
      ORDER BY ic.id`
  ).all(studentId);
}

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
    // Whether the CUSTOMER holds a copy of this invoice number, under any revision. `inv.*`
    // above already carries this row's own first_sent_at/last_sent_at/send_count, but a row
    // check is the wrong test — a Rev 2 created to correct a Rev 1 that was emailed has never
    // itself been sent, and is still a correction. The UI decides between "draft, edit
    // freely" and "issued, this needs a reason" on THIS flag. See lib/doc-sends.js.
    inv.number_sent = await invoiceNumberSent(inv.invoice_number);
    // A cancelled row whose NUMBER still has a live revision was edited-and-reissued,
    // not voided — the viewer stamps such a row REVISED instead of CANCELLED. Holds the
    // live revision number, or null (either this row is live, or the number is truly dead).
    inv.superseded_by_revision = null;
    // A cancelled row already replaced by a FRESH-NUMBER reissue (a different number's
    // row pointing back here via cancels_invoice_id). The viewer shows the link and
    // hides the Reissue button — without this, the button would stay clickable forever
    // on the dead document and could mint duplicate replacement invoices.
    inv.replaced_by_invoice = null;
    if (Number(inv.is_cancelled) === 1) {
      const liveRev = await db.prepare(
        `SELECT revision FROM invoices WHERE invoice_number=? AND COALESCE(is_cancelled,0)=0
          ORDER BY revision DESC, id DESC LIMIT 1`).get(inv.invoice_number);
      if (liveRev) inv.superseded_by_revision = Number(liveRev.revision) || 1;
      const repl = await db.prepare(
        `SELECT invoice_number FROM invoices WHERE cancels_invoice_id=? AND invoice_number <> ?
          ORDER BY id DESC LIMIT 1`).get(inv.id, inv.invoice_number);
      if (repl) inv.replaced_by_invoice = repl.invoice_number;
    }
    // ── Invoice CHAIN ── all invoice ids whose money belongs to THIS document:
    // every revision sharing this invoice_number, plus (recursively) the invoice this
    // number replaced via cancels_invoice_id and all of ITS revisions/ancestors.
    // A paid receipt on any chain member is credit toward this invoice; a receipt on
    // an UNRELATED invoice of the same student (e.g. a separate course invoice) is
    // that invoice's money and must not appear or count here. Legacy rows with
    // invoice_id NULL always belong (pre-linking data).
    const chainIds = new Set([Number(inv.id)]);
    {
      const seenNumbers = new Set();
      const queue = [inv.invoice_number];
      let guard = 0;
      while (queue.length && guard++ < 50) {
        const num = queue.shift();
        if (num == null || seenNumbers.has(num)) continue;
        seenNumbers.add(num);
        const rows = await db.prepare('SELECT id, cancels_invoice_id FROM invoices WHERE student_id=? AND invoice_number=?').all(inv.student_id, num);
        for (const r of rows) {
          chainIds.add(Number(r.id));
          if (r.cancels_invoice_id != null) {
            chainIds.add(Number(r.cancels_invoice_id));
            const parent = await db.prepare('SELECT invoice_number FROM invoices WHERE id=?').get(r.cancels_invoice_id);
            if (parent && parent.invoice_number) queue.push(parent.invoice_number);
          }
        }
      }
    }
    inv.chain_invoice_ids = Array.from(chainIds);
    // Safe to interpolate: the set only ever contains Number() values.
    const chainList = inv.chain_invoice_ids.join(',');
    // Installment schedule for this student. invoice_id is included so the viewer can
    // drop VOID rows that belong to a DIFFERENT invoice from a live invoice's schedule.
    inv.installments = await db.prepare('SELECT id, installment_number, amount, due_date, status, is_cancelled, cancelled_reason, cancelled_at, cancels_installment_id, receipt_number, invoice_id FROM installments WHERE student_id=? ORDER BY installment_number').all(inv.student_id);
    // Amount actually collected = only valid (non-cancelled) paid installments,
    // scoped to this invoice's chain so a second live invoice's payments never
    // shrink this one's Balance Due.
    inv.amount_paid = (await db.prepare(`SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=0 AND (invoice_id IS NULL OR invoice_id IN (${chainList}))`).get(inv.student_id)).t || 0;
    inv.cancelled_amount = (await db.prepare(`SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=1 AND (invoice_id IS NULL OR invoice_id IN (${chainList}))`).get(inv.student_id)).t || 0;
    // Live PAID receipts attributed to THIS invoice number — the Cancel Invoice dialog
    // warns with these figures, because the /cancel cascade voids only UNPAID rows and
    // deliberately leaves issued receipts standing (voiding a receipt is a per-receipt
    // admin action). Attribution mirrors the cascade: rows linked to any revision of
    // this number, plus unlinked (NULL invoice_id) legacy rows when the student has no
    // other invoice number that could own them.
    {
      const linkedPaid = await db.prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS t FROM installments
          WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=0
            AND invoice_id IN (SELECT id FROM invoices WHERE invoice_number=?)`
      ).get(inv.student_id, inv.invoice_number);
      const otherNumbers = await db.prepare(
        'SELECT COUNT(*) AS n FROM invoices WHERE student_id=? AND invoice_number<>?'
      ).get(inv.student_id, inv.invoice_number);
      let unlinkedPaid = { n: 0, t: 0 };
      if (Number(otherNumbers && otherNumbers.n) === 0) {
        unlinkedPaid = await db.prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS t FROM installments
            WHERE student_id=? AND invoice_id IS NULL AND status='paid' AND COALESCE(is_cancelled,0)=0`
        ).get(inv.student_id);
      }
      inv.paid_receipt_count = Number(linkedPaid.n) + Number(unlinkedPaid.n);
      inv.paid_receipt_total = Number(linkedPaid.t) + Number(unlinkedPaid.t);
    }
    // ── Unapplied credits (purely additive; all zero/empty until a credit is
    // journaled, so existing invoices render exactly as before). ──
    // Credits journaled INTO this invoice's chain — shown as a "Credit Applied"
    // line; Balance Due = total − amount_paid − credits_applied_total.
    inv.credits_applied = await creditsAppliedToChain(inv.student_id, inv.chain_invoice_ids);
    inv.credits_applied_total = inv.credits_applied.reduce((s, r) => s + Number(r.amount || 0), 0);
    // Stranded receipts this student could apply HERE — only offered on a live
    // invoice (a cancelled document can't receive money).
    inv.available_credits = Number(inv.is_cancelled) === 1 ? [] : await unappliedCredits(inv.student_id);
    // On a CANCELLED invoice: where did this number's receipts go? Lets the dead
    // document say "Receipt REC-X re-applied to INV-Y" instead of looking like
    // the money vanished.
    inv.credits_from_here = [];
    if (Number(inv.is_cancelled) === 1) {
      inv.credits_from_here = await db.prepare(
        `SELECT i.receipt_number, ic.amount, ic.applied_at,
                ti.invoice_number AS applied_to
           FROM invoice_credits ic
           JOIN installments i ON i.id = ic.source_installment_id
           JOIN invoices ti ON ti.id = ic.target_invoice_id
          WHERE ic.student_id=? AND i.invoice_id IN (SELECT id FROM invoices WHERE invoice_number=? AND student_id=?)
            AND EXISTS (SELECT 1 FROM invoices lv
                         WHERE lv.invoice_number = ti.invoice_number
                           AND COALESCE(lv.is_cancelled,0)=0)
          ORDER BY ic.id`
      ).all(inv.student_id, inv.invoice_number, inv.student_id);
    }
    res.json(inv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/:id/credits — stranded paid receipts this student could apply
// to a new invoice. Used by the post-invoice-creation prompt (Trigger 1).
router.get('/:id/credits', async (req, res) => {
  try {
    const sid = parseInt(req.params.id);
    if (isNaN(sid)) return res.status(400).json({ error: 'Invalid student id' });
    const student = await db.prepare('SELECT id FROM students WHERE id=?').get(sid);
    if (!student) return res.status(404).json({ error: 'Student not found' });
    res.json({ credits: await unappliedCredits(sid) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/invoice/:invoiceNumber/apply-credit — journal chosen stranded
// receipts onto the live revision of this invoice number. Admin-only, mirroring
// invoice/cancel and invoice/reissue: this changes what a customer owes.
// Body: { installment_ids: [..] }. The receipts themselves are never modified.
router.post('/invoice/:invoiceNumber/apply-credit', requireRole('admin'), async (req, res) => {
  try {
    const target = await db.prepare(
      `SELECT * FROM invoices WHERE invoice_number=? AND COALESCE(is_cancelled,0)=0
        ORDER BY revision DESC, id DESC LIMIT 1`
    ).get(req.params.invoiceNumber);
    if (!target) return res.status(400).json({ error: 'No live invoice with this number — credit can only be applied to a live invoice' });
    const ids = Array.isArray(req.body && req.body.installment_ids)
      ? req.body.installment_ids.map(Number).filter(n => !isNaN(n)) : [];
    if (!ids.length) return res.status(400).json({ error: 'Select at least one receipt to apply' });
    // Every chosen receipt must be genuinely available RIGHT NOW — re-derived
    // server-side so a stale UI can never double-apply or move live money.
    const avail = await unappliedCredits(target.student_id);
    const availById = new Map(avail.map(r => [Number(r.installment_id), r]));
    const chosen = [];
    for (const id of ids) {
      const r = availById.get(id);
      if (!r) return res.status(400).json({ error: 'Receipt ' + id + ' is not an available credit for this student (already applied, cancelled, or counts toward a live invoice)' });
      chosen.push(r);
    }
    const totalCredit = chosen.reduce((s, r) => s + Number(r.amount || 0), 0);
    // Never journal more than the target still owes: owed = total − payments
    // already in its chain − credits already applied to its chain.
    const chainIds = new Set([Number(target.id)]);
    {
      const seenNumbers = new Set(); const queue = [target.invoice_number]; let guard = 0;
      while (queue.length && guard++ < 50) {
        const num = queue.shift();
        if (num == null || seenNumbers.has(num)) continue;
        seenNumbers.add(num);
        const rows = await db.prepare('SELECT id, cancels_invoice_id FROM invoices WHERE student_id=? AND invoice_number=?').all(target.student_id, num);
        for (const r of rows) {
          chainIds.add(Number(r.id));
          if (r.cancels_invoice_id != null) {
            chainIds.add(Number(r.cancels_invoice_id));
            const parent = await db.prepare('SELECT invoice_number FROM invoices WHERE id=?').get(r.cancels_invoice_id);
            if (parent && parent.invoice_number) queue.push(parent.invoice_number);
          }
        }
      }
    }
    const chainArr = Array.from(chainIds);
    const chainList = chainArr.join(',');
    const chainPaid = (await db.prepare(
      `SELECT COALESCE(SUM(amount),0) AS t FROM installments
        WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=0
          AND (invoice_id IS NULL OR invoice_id IN (${chainList}))`
    ).get(target.student_id)).t || 0;
    const already = (await creditsAppliedToChain(target.student_id, chainArr))
      .reduce((s, r) => s + Number(r.amount || 0), 0);
    const owed = Number(target.total || 0) - Number(chainPaid) - already;
    if (totalCredit > owed + 0.001) {
      return res.status(400).json({ error: 'Credit of ₹' + totalCredit + ' exceeds the balance due of ₹' + Math.max(0, owed) + ' on ' + target.invoice_number + '. Apply fewer receipts.' });
    }
    for (const r of chosen) {
      await db.prepare(
        `INSERT INTO invoice_credits (student_id, source_installment_id, target_invoice_id, amount, applied_by)
         VALUES (?, ?, ?, ?, ?)`
      ).run(target.student_id, r.installment_id, target.id, Number(r.amount || 0), req.user.id);
    }
    const receipts = chosen.map(r => r.receipt_number).filter(Boolean);
    res.json({
      success: true,
      applied: totalCredit,
      count: chosen.length,
      invoice_number: target.invoice_number,
      receipts,
      message: 'Applied ₹' + totalCredit + ' from ' + (receipts.join(', ') || chosen.length + ' receipt(s)') + ' to ' + target.invoice_number
    });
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

// ── Raise an invoice for an already-enrolled but never-billed course ──────────
//
// Every live course name this PERSON has been invoiced for, lowercased. Read across
// ALL of their student records (a returning student can hold several), because the
// question "has this course been billed?" is about the person, not one row. Mirrors
// _liveCourseNames() in the UI: a course can be named either in invoices.course_name
// (possibly as "A + B") or itemised in the course_items JSON.
async function invoicedCourseNames(userId) {
  const out = new Set();
  if (!userId) return out;
  const rows = await db.prepare(`SELECT i.course_name, i.course_items
      FROM invoices i JOIN students s ON s.id = i.student_id
     WHERE s.user_id = ? AND COALESCE(i.is_cancelled,0) = 0`).all(userId);
  const push = n => { const k = String(n || '').trim().toLowerCase(); if (k) out.add(k); };
  for (const r of rows) {
    let items = null;
    if (r.course_items) { try { items = JSON.parse(r.course_items); } catch (e) { /* free text, fall through */ } }
    if (Array.isArray(items) && items.length) items.forEach(it => String((it && it.name) || '').split('+').forEach(push));
    else if (r.course_name) String(r.course_name).split('+').forEach(push);
  }
  return out;
}

// POST /students/:id/course-invoice
//
// Raises an invoice against ONE existing student record for a course that record is
// already enrolled in but has never been billed for. This is NOT the same as POST
// /students in "Add Course & Raise Invoice" mode: that path treats the body as a new
// admission and, for a returning email, always attaches to the person's OLDEST
// student row (`ORDER BY id ASC LIMIT 1`). Here the caller has clicked a specific
// course card, so the invoice must land on THAT record's id and no other.
//
// Refuses when the person already holds a live invoice for the course. The UI hides
// the button in that case, but the rule is enforced here too — a hidden button is a
// courtesy, not a control, and double-billing one course is the exact mistake this
// endpoint could otherwise make easy.
router.post('/:id/course-invoice', canSaveAdmission, async (req, res) => {
  try {
    const sid = parseInt(req.params.id) || 0;
    const stu = await db.prepare('SELECT * FROM students WHERE id=?').get(sid);
    if (!stu) return res.status(404).json({ error: 'Student not found' });

    const courseName = String((req.body && req.body.course_name) || '').trim();
    if (!courseName) return res.status(400).json({ error: 'A course name is required' });

    // A multi-course admission is billed as ONE invoice, exactly like the normal
    // admission path: course_items itemises the courses ([{name,fee},…]) and
    // course_name is the glued "A + B". A single-course caller keeps sending just
    // course_name and nothing changes for it.
    const sentItems = Array.isArray(req.body && req.body.course_items)
      ? req.body.course_items
          .map(it => ({ name: String((it && it.name) || '').trim(), fee: Math.round(Number(it && it.fee) || 0) }))
          .filter(p => p.name)
      : [];
    const billNames = sentItems.length ? sentItems.map(p => p.name) : [courseName];

    const already = await invoicedCourseNames(stu.user_id);
    for (const nm of billNames) {
      if (already.has(nm.toLowerCase())) {
        return res.status(409).json({
          error: `${nm} is already invoiced for this student. Raising another invoice would bill the same course twice — void the existing invoice first if it is wrong.`
        });
      }
    }

    const center_id = parseInt((req.body && req.body.center_id) || 0) || stu.center_id || null;
    const batch_id = parseInt((req.body && req.body.batch_id) || 0) || stu.batch_id || null;
    const plan = String((req.body && req.body.fee_plan) || '').trim() || 'full';
    const invDate = /^\d{4}-\d{2}-\d{2}$/.test((req.body && req.body.invoice_date) || '')
      ? req.body.invoice_date : todayIST();

    const fb = await computeFeeBreakup({
      base: req.body && req.body.base_fee,
      center_id,
      manual_discount: req.body && req.body.manual_discount,
      manual_discount_type: (req.body && req.body.manual_discount_type) || 'percent',
      gst_applied: req.body && req.body.gst_applied
    });
    if (!(fb.base > 0)) return res.status(400).json({ error: 'The course fee must be greater than zero' });
    if (!(fb.total > 0)) return res.status(400).json({ error: 'The discounts cannot reduce the payable amount to zero' });

    const discReason = resolveDiscountReason({
      manualDisc: fb.manualDisc,
      reason: req.body && req.body.manual_discount_reason,
      note: req.body && req.body.manual_discount_note
    });
    if (discReason.error) return res.status(400).json({ error: discReason.error });

    // The schedule must reconcile to the invoice total. An unreconciled schedule is
    // what leaves fee_plan lying about the real installments (see the schedTrustworthy
    // guard in syncStudentFeesFromInvoices), so it is rejected rather than stored.
    const sent = Array.isArray(req.body && req.body.installments) ? req.body.installments : [];
    let schedule = sent
      .map(r => ({
        amount: Math.round(Number(r && r.amount) || 0),
        due: (r && r.due_date && /^\d{4}-\d{2}-\d{2}/.test(String(r.due_date))) ? String(r.due_date).slice(0, 10) : null
      }))
      .filter(r => r.amount > 0);
    if (schedule.length) {
      const schedTotal = schedule.reduce((s, r) => s + r.amount, 0);
      if (schedTotal !== fb.total) {
        return res.status(400).json({ error: `The installment schedule adds up to ${schedTotal}, but the invoice total is ${fb.total}.` });
      }
    } else {
      // No explicit schedule: derive one from the plan, same arithmetic as a new admission.
      const planCounts = { 'full': 1, 'lump-sum': 1, '3-installment': 3, '6-installment': 6 };
      const n = planCounts[plan] || 1;
      const each = Math.round(fb.total / n);
      schedule = [];
      for (let i = 0; i < n; i++) {
        const d = new Date(invDate); d.setMonth(d.getMonth() + i);
        // Last slot absorbs the rounding remainder so the schedule always reconciles.
        const amt = (i === n - 1) ? (fb.total - each * (n - 1)) : each;
        schedule.push({ amount: amt, due: d.toISOString().slice(0, 10) });
      }
    }

    const invNo = await nextInvoiceNumber();
    const due = new Date(invDate); due.setDate(due.getDate() + 7);
    const dueDate = due.toISOString().slice(0, 10);
    const courseItems = JSON.stringify(sentItems.length ? sentItems : [{ name: courseName, fee: fb.base }]);
    const invRes = await db.prepare(
      `INSERT INTO invoices (invoice_number,student_id,center_id,course_name,course_items,base_fee,
        center_discount_amount,manual_discount_amount,manual_discount_reason,manual_discount_note,
        discount_total,taxable_amount,
        gst_applied,gst_amount,total,fee_plan,invoice_date,due_date)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(invNo, sid, center_id, courseName, courseItems, fb.base,
      fb.centerDisc, fb.manualDisc, discReason.reason, discReason.note,
      fb.discTotal, fb.taxable,
      fb.gstApplied, fb.gstAmt, fb.total, plan, invDate, dueDate);
    const invId = invRes && invRes.lastInsertRowid;

    // Continue the record's existing numbering so a later course's installments never
    // collide with slots already paid against an earlier one.
    const startNum = Number((await db.prepare(
      'SELECT COALESCE(MAX(installment_number),0) AS n FROM installments WHERE student_id=?'
    ).get(sid)).n) || 0;
    const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status, invoice_id) VALUES (?,?,?,?,?,?)');
    for (let i = 0; i < schedule.length; i++) {
      let d = schedule[i].due;
      if (!d) { const dd = new Date(invDate); dd.setMonth(dd.getMonth() + i); d = dd.toISOString().slice(0, 10); }
      await insertInst.run(sid, startNum + i + 1, schedule[i].amount, d, 'pending', invId || null);
    }

    // The form is pre-filled with the record's current centre and batch, so a changed
    // value is a deliberate correction — apply it and make sure the enrolment exists.
    if (batch_id) {
      await db.prepare(`INSERT INTO enrollments (student_id,batch_id,status,ended_date) VALUES (?,?,'active',NULL)
        ON CONFLICT (student_id,batch_id) DO UPDATE SET status='active', ended_date=NULL`).run(sid, batch_id);
    }
    await db.prepare('UPDATE students SET batch_id=COALESCE(?,batch_id), center_id=COALESCE(?,center_id) WHERE id=?')
      .run(batch_id || null, center_id || null, sid);

    // These courses are billed now — take them off the pending list a skip-invoice
    // admission left behind, so the card stops offering "+ Add Invoice" for them.
    if (stu.pending_course_items) {
      try {
        const pend = JSON.parse(stu.pending_course_items);
        if (Array.isArray(pend)) {
          const billed = new Set(billNames.map(n => n.toLowerCase()));
          const left = pend.filter(p => !billed.has(String((p && p.name) || '').trim().toLowerCase()));
          if (left.length !== pend.length) {
            await db.prepare('UPDATE students SET pending_course_items=? WHERE id=?')
              .run(left.length ? JSON.stringify(left) : null, sid);
          }
        }
      } catch (e) { /* unreadable JSON — leave it for a human to look at */ }
    }

    // Fee columns are DERIVED — this recomputes them from the live invoices, which now
    // include the one just raised. Never assign fb.total to students.total_fee directly:
    // a multi-course record must hold the SUM across all of its live invoices.
    const synced = await syncStudentFeesFromInvoices(sid);

    res.json({
      message: 'Invoice raised', invoice_number: invNo, invoice_id: invId,
      total: fb.total, installments: schedule.length, email_sent: false,
      student_total_fee: synced ? synced.total_fee : undefined,
      student_fee_plan: synced ? synced.fee_plan : undefined
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/invoice/:invoiceNumber/cancel — void an invoice (accounting rule:
// financial documents are never deleted, only voided and kept on record). The row
// stays with a red VOID stamp; a corrected invoice can then be reissued (see /reissue).
//
// ADMIN ONLY (admin === CEO). Voiding an invoice the customer already holds is a
// financial reversal. It is locked to the role, not to edit_fees, because edit_fees
// is also held by coordinators and can be widened further by a saved row in
// role_permissions; requireRole cannot be widened from Settings.
router.post('/invoice/:invoiceNumber/cancel', requireRole('admin'), async (req, res) => {
  try {
    const reason = (req.body && req.body.reason ? String(req.body.reason) : '').trim();
    if (!reason) return res.status(400).json({ error: 'A cancellation reason is required' });
    // Cancel the LATEST revision of this number (older revisions are already voided).
    const inv = await db.prepare('SELECT id, student_id, is_cancelled FROM invoices WHERE invoice_number=? ORDER BY revision DESC, id DESC LIMIT 1').get(req.params.invoiceNumber);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    if (Number(inv.is_cancelled) === 1) return res.status(400).json({ error: 'This invoice is already cancelled' });
    // Freeze the schedule AS IT STANDS RIGHT NOW onto the row being voided, BEFORE the
    // cascade below stamps anything. Edit Invoice (cancel + reissue in one click) then
    // amends the installment rows in place, so this JSON is the only surviving record of
    // what this revision's schedule looked like — the viewer renders it when showing a
    // superseded revision. Same columns as GET /invoice/:n serves for the live schedule,
    // so the frontend's existing chain-collapse pipeline works on it unchanged.
    const scheduleSnapshot = JSON.stringify(await db.prepare(
      'SELECT id, installment_number, amount, due_date, status, is_cancelled, cancelled_reason, cancelled_at, cancels_installment_id, receipt_number FROM installments WHERE student_id=? ORDER BY installment_number'
    ).all(inv.student_id));
    await db.prepare("UPDATE invoices SET is_cancelled=1, cancelled_reason=?, cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'), schedule_snapshot=? WHERE id=?").run(reason, scheduleSnapshot, inv.id);
    // ── Cascade: an invoice's UNPAID installments die with it ─────────────────────
    // A pending/overdue installment is only a claim created by this invoice; once the
    // invoice is voided the claim no longer exists, so those rows are stamped cancelled
    // (never deleted — same accounting rule as everything else here). PAID rows are
    // deliberately left alone: each holds an issued receipt, and voiding a receipt is a
    // separate financial reversal the admin performs per-receipt via
    // POST /fees/installments/:id/cancel. The reason is prefixed with the invoice
    // number — /reissue below keys on that exact prefix to reinstate these rows when
    // the cancel is step 1 of an Edit Invoice (cancel-and-reissue) correction.
    const cascadeReason = `Invoice ${req.params.invoiceNumber} cancelled: ${reason}`;
    await db.prepare(
      `UPDATE installments SET is_cancelled=1, cancelled_reason=?, cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
        WHERE status <> 'paid' AND COALESCE(is_cancelled,0)=0
          AND invoice_id IN (SELECT id FROM invoices WHERE invoice_number=?)`
    ).run(cascadeReason, req.params.invoiceNumber);
    // Legacy rows and rows rebuilt by an earlier /reissue reconcile carry a NULL
    // invoice_id, so the linked UPDATE above cannot see them. A NULL row can only be
    // safely attributed to this invoice when the student now has NO live invoice left
    // (this was the only live claim); with another live invoice standing, a NULL row
    // might belong to it, so those are left untouched.
    const otherLive = await db.prepare(
      'SELECT COUNT(*) AS n FROM invoices WHERE student_id=? AND COALESCE(is_cancelled,0)=0'
    ).get(inv.student_id);
    if (Number(otherLive && otherLive.n) === 0) {
      await db.prepare(
        `UPDATE installments SET is_cancelled=1, cancelled_reason=?, cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')
          WHERE student_id=? AND invoice_id IS NULL AND status <> 'paid' AND COALESCE(is_cancelled,0)=0`
      ).run(cascadeReason, inv.student_id);
    }
    // Voiding one of several invoices must drop its amount off the admission total.
    // If this was the student's ONLY invoice the helper deliberately no-ops rather than
    // zeroing the row (see syncStudentFeesFromInvoices) — and in the Edit Invoice flow a
    // /reissue follows within the same click, which puts the corrected figure straight back.
    await syncStudentFeesFromInvoices(inv.student_id);
    // NO automatic email. Cancelling is an internal accounting action; whether the
    // student should be told, and when, is the admin's call. The admin sends it with
    // the "Email to Student" button in the invoice viewer (POST /students/email-docs).
    // Do not reinstate a fire-and-forget notice here.
    res.json({ success: true, message: 'Invoice cancelled', email_sent: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/invoice/:invoiceNumber/reissue — issue a corrected invoice with a
// NEW number to replace a cancelled one. The original MUST be cancelled first. The
// new invoice is linked back to the original via cancels_invoice_id. Editable fields
// (course, base fee, discount, GST, due date) are recomputed server-side.
//
// ADMIN ONLY (admin === CEO) — pairs with /cancel above; a reissue only ever follows
// a cancellation, so the same role lock applies.
router.post('/invoice/:invoiceNumber/reissue', requireRole('admin'), async (req, res) => {
  try {
    // A number can now hold several revisions (Rev 1, Rev 2…). Target the LATEST one.
    const orig = await db.prepare('SELECT * FROM invoices WHERE invoice_number=? ORDER BY revision DESC, id DESC LIMIT 1').get(req.params.invoiceNumber);
    if (!orig) return res.status(404).json({ error: 'Original invoice not found' });
    if (Number(orig.is_cancelled) !== 1) return res.status(400).json({ error: 'The original invoice must be cancelled before a corrected one can be reissued' });
    // Undo the /cancel cascade before anything else. In the Edit Invoice flow the
    // frontend calls /cancel and then /reissue in one click; /cancel has just voided
    // this invoice's unpaid installments, but a reissue means the schedule lives on
    // (corrected), so those rows are reinstated here — which restores the exact live
    // set the reconcile below has always operated on. Matched by the reason prefix
    // /cancel stamps plus status <> 'paid': individually voided RECEIPTS are always
    // paid rows, so they can never be caught by this and stay voided.
    await db.prepare(
      `UPDATE installments SET is_cancelled=0, cancelled_reason=NULL, cancelled_at=NULL
        WHERE student_id=? AND status <> 'paid' AND COALESCE(is_cancelled,0)=1 AND cancelled_reason LIKE ?`
    ).run(orig.student_id, `Invoice ${orig.invoice_number} cancelled:%`);
    const { course_name, base_fee, manual_discount, manual_discount_type, gst_applied, due_date, installments,
      manual_discount_reason, manual_discount_note, course_items } = req.body || {};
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
    // A correction inherits the cancelled invoice's discount reason when the client does
    // not send one, so re-saving an untouched discount does not blank out why it was
    // given. Sending an empty string is different from sending nothing: it means the
    // reason was actively cleared, and is left to fail validation if a discount remains.
    const reissueReason = resolveDiscountReason({
      manualDisc: fb.manualDisc,
      reason: (manual_discount_reason === undefined) ? orig.manual_discount_reason : manual_discount_reason,
      note: (manual_discount_note === undefined) ? orig.manual_discount_note : manual_discount_note
    });
    if (reissueReason.error) return res.status(400).json({ error: reissueReason.error });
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
    // ── Course itemisation is CARRIED FORWARD, not rebuilt ────────────────────────
    //
    // An invoice raised at admission for three courses holds one line PER course
    // (course_items = [{name,fee},…]) with a glued course_name ("A + B + C"). This used to
    // unconditionally write a SINGLE line built from the glued name, which permanently
    // destroyed that breakdown on every edit. INV-2026-013 went from
    //   [{AI Foundation,21000},{Professional in Cyber Security Expert,30000}]
    // to
    //   [{"AI Foundation + Professional in Cyber Security Expert",51000}]
    // and it cannot be reconstructed afterwards, because a course's BILLED fee is not
    // necessarily its master fee — that AI Foundation was billed ₹21,000 against a
    // ₹30,000 master. The split is only ever known here, so it is inherited.
    //
    // Inherited only while it still describes the money being billed: the course name must
    // be unchanged AND the lines must sum to the new base. If the base moved or the course
    // was renamed, the old split no longer says anything true about this invoice, so the
    // single-line form is written instead — the previous behaviour, now the fallback rather
    // than the rule.
    //
    // A SUPPLIED split wins over both: Edit Invoice lets the admin correct the fee beside
    // each course, and those figures are the only place the new breakdown exists. It is
    // accepted only when it is internally honest — every line named, no negative fee, and
    // the lines adding up to exactly the base being billed — and only when it still bills
    // the same courses the invoice being corrected billed. Anything else is a 400 rather
    // than a silent fallback, because quietly flattening the split is the bug this fixes.
    let courseItemsJson = JSON.stringify([{ name: newCourse || 'Course Fee', fee: fb.base }]);
    let origItems = null;
    try {
      origItems = orig.course_items
        ? (typeof orig.course_items === 'string' ? JSON.parse(orig.course_items) : orig.course_items)
        : null;
    } catch (e) { origItems = null; }
    if (course_items !== undefined && course_items !== null) {
      const v = validateCourseItems(course_items, fb.base, origItems);
      if (v.error) return res.status(400).json({ error: v.error });
      courseItemsJson = JSON.stringify(v.items);
    } else if (String(newCourse || '').trim() === String(orig.course_name || '').trim()) {
      const prev = origItems;
      if (Array.isArray(prev) && prev.length) {
        const kept = prev
          .map(it => ({ name: String((it && it.name) || '').trim(), fee: Math.round(Number(it && it.fee) || 0) }))
          .filter(it => it.name);
        const sum = kept.reduce((s, it) => s + it.fee, 0);
        // kept.length === prev.length rejects a partially unreadable array rather than
        // silently billing fewer courses than the invoice being corrected listed.
        if (kept.length === prev.length && sum === Math.round(fb.base)) {
          courseItemsJson = JSON.stringify(kept);
        }
      }
    }
    // The invoice's own plan label, derived from the schedule actually being saved so the
    // "Installment Schedule (3-installment)" heading on the PDF cannot contradict the rows
    // printed beneath it. With no new schedule supplied, the original's label stands.
    const newPlan = (cleanInst && derivePlanFromAmounts(cleanInst.map(r => r.amount))) || orig.fee_plan;
    // Two distinct correction flows share this endpoint, told apart by fresh_number:
    //  - EDIT INVOICE (fresh_number absent): the correction keeps the SAME number and
    //    bumps the revision (Rev 1 -> Rev 2). The cancelled original is stamped
    //    REVISED and stays on record for audit.
    //  - REISSUE AFTER A CANCELLATION (fresh_number: true, sent by the standalone
    //    "Reissue Corrected Invoice" button): a cancelled document is dead paper — the
    //    replacement is a BRAND-NEW invoice with the next number at Rev 1. The old one
    //    keeps its red CANCELLED stamp and frozen schedule snapshot forever, and the
    //    two stay linked through cancels_invoice_id below.
    const wantsFreshNumber = !!(req.body && req.body.fresh_number);
    const invNo = wantsFreshNumber ? await nextInvoiceNumber() : orig.invoice_number;
    const newRev = wantsFreshNumber ? 1 : (Number(orig.revision) || 1) + 1;
    const today = todayIST();
    const newDue = (due_date && String(due_date).trim()) ? String(due_date).trim() : orig.due_date;
    const row = await db.prepare(
      `INSERT INTO invoices (invoice_number,revision,student_id,center_id,course_name,course_items,base_fee,
        center_discount_amount,manual_discount_amount,manual_discount_reason,manual_discount_note,
        discount_total,taxable_amount,
        gst_applied,gst_amount,total,fee_plan,invoice_date,due_date,is_cancelled,cancels_invoice_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?) RETURNING id`
    ).get(invNo, newRev, orig.student_id, orig.center_id, newCourse, courseItemsJson, fb.base,
      fb.centerDisc, fb.manualDisc, reissueReason.reason, reissueReason.note,
      fb.discTotal, fb.taxable, fb.gstApplied, fb.gstAmt, fb.total,
      newPlan, today, newDue, orig.id);
    // Re-link the live schedule to the corrected invoice row. The reinstate above
    // restored the rows /cancel had just voided, but they still carried the OLD
    // invoice row's id — on a fresh-number reissue that document is dead paper, so
    // the profile grouped the entire schedule (paid receipts included) under the
    // cancelled invoice and the new one showed "No installments on this invoice
    // yet". Paid rows move too: their receipts carry forward to the corrected
    // invoice, and the audit link survives through cancels_invoice_id. Matching on
    // the ORIGINAL number catches every superseded revision of it; excluding the
    // fresh row id keeps this a no-op for rows already pointing at the new invoice.
    await db.prepare(
      `UPDATE installments SET invoice_id=?
        WHERE student_id=? AND COALESCE(is_cancelled,0)=0
          AND invoice_id IN (SELECT id FROM invoices WHERE invoice_number=? AND id<>?)`
    ).run(row.id, orig.student_id, orig.invoice_number, row.id);
    // Reconcile the installment schedule when an edited one was supplied. Existing rows
    // are updated in place (index-aligned) so already-paid rows keep their receipt,
    // paid_date and status; extra rows are inserted; surplus UNPAID rows are removed.
    if (cleanInst) {
      // Reconcile ONLY the live schedule; cancelled/voided receipt rows are left
      // untouched (they are kept purely for the audit trail, not as schedule slots).
      const existing = await db.prepare('SELECT * FROM installments WHERE student_id=? AND COALESCE(is_cancelled,0)=0 ORDER BY installment_number').all(orig.student_id);
      const updInst = db.prepare('UPDATE installments SET installment_number=?, amount=?, due_date=? WHERE id=?');
      const renumInst = db.prepare('UPDATE installments SET installment_number=? WHERE id=?');
      // New slots are linked to the corrected invoice row so a later cancel of this
      // invoice can find them (the /cancel cascade matches on installments.invoice_id).
      const insInst = db.prepare("INSERT INTO installments (student_id, installment_number, amount, due_date, status, invoice_id) VALUES (?,?,?,?,'pending',?)");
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
          await insInst.run(orig.student_id, i + 1, cleanInst[i].amount, due, row.id);
        }
      }
      // Remove any leftover rows beyond the new schedule length — but only unpaid ones.
      for (let i = cleanInst.length; i < existing.length; i++) {
        if (existing[i].status !== 'paid') await delInst.run(existing[i].id);
      }
    }
    // The admission record is what Edit Student, the student profile and every fee
    // report read from, so it has to follow the corrected invoice. Without this the
    // invoice says one figure and the admission says the pre-edit one — which is the
    // exact disagreement the frozen fields on Edit Student exist to prevent.
    const synced = await syncStudentFeesFromInvoices(orig.student_id);

    // NO automatic email. The corrected invoice is saved and shown to the admin first;
    // the admin reviews it and then sends it with the "Email to Student" button in the
    // invoice viewer (POST /students/email-docs). This is what stops an edit from firing
    // two mails at the customer. Do not reinstate a fire-and-forget send here.
    res.json({ message: 'Corrected invoice issued', invoice_number: invNo, revision: newRev, id: row.id, total: fb.total, email_sent: false,
      student_total_fee: synced ? synced.total_fee : undefined, student_fee_plan: synced ? synced.fee_plan : undefined });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/email-docs — email the student ONE message with the invoice
// (and, when a paid installment id is supplied, the receipt too) attached as PDFs.
// Body: { invoice_number?, installment_id? } — at least one is required.
//
// This is the ONLY place an invoice or receipt is emailed on demand. Cancel, reissue
// and revise deliberately send nothing by themselves; the admin reviews the document
// and then presses "Email to Student" / "Email Receipt", which lands here. The wording
// adapts to the document's state so a cancelled invoice does not go out under a
// "Welcome to Rooman" subject line. Every send is logged to sent_emails by
// notify.sendEmail(), so Sent Mails shows exactly what the customer received.
router.post('/email-docs', async (req, res) => {
  try {
    let { invoice_number, installment_id, context } = req.body || {};
    if (!invoice_number && !installment_id) {
      return res.status(400).json({ error: 'invoice_number or installment_id is required' });
    }
    // `context` says WHY this send is happening, and it is the ONLY thing that can
    // produce the "corrected … replaces the copy sent to you earlier" wording.
    //
    // It used to be inferred from revision > 1, which was wrong: revision is a
    // PERMANENT property of the document, but "this replaces what I sent you" is a
    // one-off event. Once an invoice had been edited even months earlier, every later
    // send - including a student simply asking for their copy again - went out
    // announcing a correction the admin had not just made.
    //
    // 'revised' is set only by the "Email to student now" prompt shown immediately
    // after an edit. The plain ✉ buttons send nothing, so a routine resend reads as a
    // routine resend. Cancellation wording below stays state-driven, because a
    // cancelled document must never go out looking valid.
    const sendingRevision = String(context || '') === 'revised';

    // Receipt-only call (from the receipt viewer): resolve the invoice this receipt
    // belongs to via installments.invoice_id. Legacy rows may be unlinked (NULL) —
    // those send the receipt on its own rather than failing.
    let instRow = null;
    if (installment_id) {
      instRow = await db.prepare(
        `SELECT i.id, i.is_cancelled, i.cancels_installment_id,
                (SELECT invoice_number FROM invoices WHERE id = i.invoice_id) AS invoice_number
           FROM installments i WHERE i.id=?`).get(installment_id);
      if (!instRow) return res.status(404).json({ error: 'Receipt not found' });
      if (!invoice_number) invoice_number = instRow.invoice_number || null;
    }

    const attachments = [];
    let to = null, studentName = 'Student', inv = null;

    if (invoice_number) {
      const invOut = await pdfDocs.buildInvoicePdf(invoice_number);
      if (!invOut) return res.status(404).json({ error: 'Invoice not found' });
      inv = invOut.inv;
      to = inv.student_email;
      studentName = inv.student_name || 'Student';
      attachments.push({ filename: invOut.filename, content: invOut.buffer, contentType: 'application/pdf' });
    }

    let receiptNumber = null, receiptCancelled = false, receiptRevised = false;
    if (installment_id) {
      const recOut = await pdfDocs.buildReceiptPdf(installment_id).catch(() => null);
      if (recOut) {
        attachments.push({ filename: recOut.filename, content: recOut.buffer, contentType: 'application/pdf' });
        receiptNumber = recOut.receipt && recOut.receipt.receipt_number;
        if (!to) { to = recOut.receipt && recOut.receipt.student_email; studentName = (recOut.receipt && recOut.receipt.student_name) || studentName; }
      }
      receiptCancelled = Number(instRow.is_cancelled) === 1;
      receiptRevised = !receiptCancelled && instRow.cancels_installment_id != null;
    }
    if (!attachments.length) return res.status(404).json({ error: 'Nothing to send — no document could be built' });

    // Don't attempt delivery to the auto-generated placeholder addresses.
    if (!to || /@rooman\.local$/i.test(to)) {
      return res.json({ sent: false, reason: 'no real email on file', to: to || null, attachments: attachments.length });
    }

    // Wording follows the state of the document being sent.
    const invCancelled = !!(inv && Number(inv.is_cancelled) === 1);
    const invRevised = !!(inv && Number(inv.revision) > 1);
    const both = attachments.length > 1;
    const docWord = both ? 'invoice and payment receipt' : (invoice_number ? 'invoice' : 'payment receipt');
    let subject, lead;
    if (invCancelled) {
      subject = `Invoice Cancelled — ${invoice_number}`;
      lead = `<p>This is to inform you that your invoice <strong>${invoice_number}</strong> has been <strong>cancelled</strong>. The cancelled document is attached for your records.</p>`
        + (inv.cancelled_reason ? `<p><strong>Reason:</strong> ${inv.cancelled_reason}</p>` : '')
        + `<p>If a corrected invoice applies, it will be sent to you separately.</p>`;
    } else if (receiptCancelled) {
      subject = `Payment Receipt Cancelled — ${receiptNumber || ''}`;
      lead = `<p>This is to inform you that your payment receipt <strong>${receiptNumber || ''}</strong> has been <strong>cancelled</strong>. The cancelled document is attached for your records.</p>`
        + `<p>If a revised receipt applies, it will be sent to you separately.</p>`;
    } else if (sendingRevision && (invRevised || receiptRevised)) {
      // Both conditions: the caller must say it is sending a correction AND the document
      // must actually be a revision, so a stray context cannot claim a correction that
      // never happened.
      const what = invRevised ? `corrected invoice <strong>${invoice_number}</strong>` : `revised payment receipt <strong>${receiptNumber || ''}</strong>`;
      subject = invRevised
        ? `Your Corrected Invoice — ${invoice_number}`
        : `Your Revised Payment Receipt — ${receiptNumber || ''}`;
      lead = `<p>Please find attached your ${what}, which replaces the copy sent to you earlier. Kindly use this version for your records.</p>`;
    } else {
      subject = both
        ? `Your Rooman Admission Documents — Invoice ${invoice_number}${receiptNumber ? ' & Receipt ' + receiptNumber : ''}`
        : (invoice_number ? `Your Rooman Invoice — ${invoice_number}` : `Your Rooman Payment Receipt — ${receiptNumber || ''}`);
      lead = `<p>Welcome to Rooman Technologies! Please find your ${docWord} attached to this email as PDF${both ? 's' : ''}.</p>`;
    }

    const html = `<p>Dear ${studentName},</p>
      ${lead}
      <p>${invoice_number ? `<strong>Invoice No:</strong> ${invoice_number}${invRevised ? ` (Rev ${Number(inv.revision)})` : ''}` : ''}${receiptNumber ? `${invoice_number ? '<br>' : ''}<strong>Receipt No:</strong> ${receiptNumber}` : ''}</p>
      <p>Keep these documents for your records. For any queries, write to accounts@rooman.net.</p>
      <br><p>— Rooman Technologies</p>`;

    // `module` tags the row this send writes to sent_emails, so the admin Sent Mails page
    // can be filtered to document sends. Without it every one of these logged as NULL and
    // was indistinguishable from any other mail the system sends.
    const result = await notify.sendEmail(to, subject, html, attachments, { module: 'invoice-receipt' });
    const sent = !(result && (result.skipped || result.error));

    // Record the send AGAINST THE DOCUMENTS, not just in the mail log.
    //
    // This is the fact the whole draft-vs-issued distinction rests on: an invoice the
    // customer has never received can be corrected in silence, and one they are holding
    // cannot. sent_emails cannot answer that question — it stores the message, and the
    // invoice number survives only as free text inside a subject line. So it is stamped here.
    //
    // ONLY ON ACTUAL DELIVERY. A failed send leaves the document a draft, which is correct:
    // nobody has seen it, so nothing has been committed to. Note the early return above
    // already exits before this point for placeholder @rooman.local addresses.
    //
    // Only the row that was really emailed is stamped, so the record says WHICH revision the
    // customer holds. Callers asking "has this invoice been sent" must therefore test the
    // whole number with EXISTS, not this one row — see markDocumentSent's note and
    // migrations/0007_track_document_sends.sql.
    //
    // Stamping must never turn a delivered email into an HTTP error: the mail has already
    // gone and telling the user it failed would be worse than a missing timestamp. So this
    // is best-effort and logs rather than throws, exactly like the sent_emails write.
    if (sent) {
      try { await markDocumentSent({ invoiceNumber: invoice_number, invoiceId: inv && inv.id, installmentId: installment_id, to }); }
      catch (e) { console.error('[document send stamp ERROR]', e.message); }
    }

    res.json({ sent, to, attachments: attachments.length, invoice_number, receipt_number: receiptNumber, detail: result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /students/:id/send-credentials — email this student their portal login, on
// demand. The counterpart to /email-docs: that one sends the money documents, this one
// sends the account.
//
// Nothing sends credentials automatically any more (see POST / and /bulk-import), so
// this is the ONLY path by which a student or guardian is told how to sign in.
//
// WHY IT RESETS THE PASSWORD FIRST
// The password is stored as a bcrypt hash and cannot be read back, and nothing records
// whether a student has changed theirs since admission. So an email that simply asserted
// "your password is student123" would be a guess, and wrong for anyone who had already
// changed it. Instead the button MAKES the statement true: it writes a fresh
// student123 hash and sets must_change_password, so the mail is accurate and the student
// is forced to pick their own password at first sign-in.
//
// The cost of that is real and the UI must warn about it: pressing this for a student who
// is already using the portal invalidates the password they were using. That is the
// deliberate trade — an accurate email over a convenient one.
//
// WHO CAN PRESS IT: canSaveAdmission, i.e. exactly the people who could already cause
// this email to be sent by creating the admission. It is not narrowed to admin, because
// that would take a job counsellors already did away from them; it is not opened wider,
// because it rewrites a credential.
router.post('/:id/send-credentials', canSaveAdmission, async (req, res) => {
  try {
    const bcrypt = require('bcryptjs');
    const { resolveBaseUrl } = require('../lib/base-url');
    const s = await db.prepare(`SELECT s.id, s.user_id, s.parent_email, s.guardian_name,
        u.name, u.email AS login
      FROM students s JOIN users u ON s.user_id = u.id WHERE s.id = ?`).get(req.params.id);
    if (!s) return res.status(404).json({ error: 'Student not found' });

    // An address we generated ourselves (@rooman.local) is a working login with no inbox
    // behind it. Sending to it would be silently discarded, so it is not attempted.
    const studentInbox = /@rooman\.local$/i.test(String(s.login || '')) ? null : (s.login || null);
    const guardianInbox = (s.parent_email || '').trim() || null;
    if (!studentInbox && !guardianInbox) {
      return res.status(400).json({
        error: 'This student has no email address on file, and no guardian email either, '
          + 'so there is nowhere to send the login to. Add an email on the profile first. '
          + 'Their login is ' + (s.login || 'unknown') + ' and the password has NOT been changed.'
      });
    }

    // Reset only AFTER we know a send is possible, so a failed attempt does not leave the
    // student locked out of a password nobody was told about.
    const password = 'student123';
    await db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?')
      .run(bcrypt.hashSync(password, 10), s.user_id);

    const loginUrl = resolveBaseUrl(req);
    const sent = [], failed = [];

    if (studentInbox) {
      const r = await notify.sendWelcomeCredentials({
        to: studentInbox, name: s.name, role: 'Student', password, loginUrl, mustChange: true
      }).catch(e => ({ error: e.message }));
      if (r && (r.error || r.skipped)) failed.push({ to: studentInbox, reason: r.error || 'Email is not configured' });
      else sent.push(studentInbox);
    }

    if (guardianInbox) {
      // The guardian is told the STUDENT's login, not given an account of their own, so
      // this is a tailored message rather than the generic welcome helper.
      const r = await notify.sendEmail(
        guardianInbox,
        'Rooman ERP — Login Details for ' + s.name,
        '<p>Dear ' + (s.guardian_name || 'Guardian') + ',</p>'
        + '<p>A student account has been created for <strong>' + s.name + '</strong> on the Rooman ERP. '
        + 'Please keep these login details safe.</p>'
        + '<p>' + (loginUrl ? '<strong>Login page:</strong> <a href="' + loginUrl + '">' + loginUrl + '</a><br>' : '')
        + '<strong>Email:</strong> ' + s.login + '<br>'
        + '<strong>Temporary password:</strong> ' + password + '</p>'
        + '<p>Your ward will be asked to choose their own password when they first sign in.</p>'
        + '<p>— Rooman Technologies</p>'
      ).catch(e => ({ error: e.message }));
      if (r && (r.error || r.skipped)) failed.push({ to: guardianInbox, reason: r.error || 'Email is not configured' });
      else sent.push(guardianInbox);
    }

    // The password WAS reset even if every send failed — say so plainly rather than
    // reporting a clean failure, because the student's old password no longer works.
    if (!sent.length) {
      return res.status(502).json({
        error: 'The password was reset to ' + password + ', but the email could not be sent ('
          + (failed[0] && failed[0].reason || 'unknown error') + '). Tell the student their new password by hand.',
        password_reset: true, sent: [], failed
      });
    }
    res.json({
      message: 'Login credentials sent to ' + sent.join(', ')
        + (failed.length ? ' (failed for ' + failed.map(f => f.to).join(', ') + ')' : ''),
      sent, failed, password_reset: true, login: s.login
    });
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

    // ── Fields frozen after admission ─────────────────────────────────────────
    // total_fee, admission_date and fee_plan are what the invoice and the whole
    // installment schedule were generated from. Editing them here would change the
    // record while the documents the student already holds keep the old figures, and
    // nothing regenerates the installments (see the fee_plan note below). So they are
    // read-only once the student exists, for EVERY role including admin - this is
    // document integrity, not a permission level. The Edit Student form greys them
    // out to match; this guard is what makes it real.
    //
    // The legitimate way to change a fee is Fees & Dues -> the invoice -> Edit
    // Invoice, which issues a numbered revision and leaves an audit trail.
    //
    // Unchanged values are accepted, because the form posts the whole object back.
    const _same = (a, b) => {
      if (a === undefined || a === null || a === '') return true;   // not being set
      const d = v => (v instanceof Date) ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
      if (b instanceof Date || /^\d{4}-\d{2}-\d{2}/.test(String(b || ''))) return d(a) === d(b);
      if (!isNaN(Number(a)) && !isNaN(Number(b))) return Math.abs(Number(a) - Number(b)) < 0.01;
      return String(a).trim() === String(b == null ? '' : b).trim();
    };
    const _frozen = [];
    if (!_same(total_fee, stu.total_fee)) _frozen.push('Total Fee');
    if (!_same(admission_date, stu.admission_date)) _frozen.push('Admission Date');
    if (!_same(fee_plan, stu.fee_plan)) _frozen.push('Installment Plan');
    if (_frozen.length) {
      return res.status(400).json({
        error: _frozen.join(' and ') + ' cannot be changed after admission, because the '
          + 'invoice and installment schedule are already based on them. Use Fees & Dues '
          + '\u2192 the invoice \u2192 Edit Invoice to issue a corrected invoice instead.'
      });
    }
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
    if (status        !== undefined) { fields.push('status=?');         vals.push(status        || null); }
    // total_fee, admission_date and fee_plan are deliberately NOT updatable here -
    // see the frozen-fields guard above, which has already rejected any attempt to
    // change them. Leaving them out also means a form that posts an empty Total Fee
    // can no longer write NULL over the stored fee.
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
          .run(wasCertified ? 'completed' : 'transferred', todayIST(), req.params.id, stu.batch_id);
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
        const admDate = (stu.admission_date || todayIST());
        const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status, invoice_id) VALUES (?,?,?,?,?,?)');
        // Map each ticked batch to its course so a new course can claim its own batch.
        //
        // Batches the student is ALREADY actively enrolled in (other than the primary)
        // are held back from this map. The edit form now pre-ticks them so the field
        // reflects reality, and without this guard a newly added course could claim
        // one and move it onto a brand-new student record — an existing enrolment
        // silently relocating because the form finally displayed it. Only genuinely
        // new ticks are up for grabs, which is what the ticked list used to contain.
        const heldBatchIds = new Set(
          (await db.prepare("SELECT batch_id FROM enrollments WHERE student_id=? AND status='active'").all(req.params.id))
            .map(r => Number(r.batch_id)).filter(bid => bid && bid !== Number(batch_id ?? 0)));
        const claimable = tickedBatchIds.filter(b => !heldBatchIds.has(Number(b)));
        const batchByCourse = new Map();
        if (claimable.length) {
          const rows = await db.prepare(`SELECT id, course_id FROM batches WHERE id IN (${claimable.map(() => '?').join(',')})`).all(...claimable);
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
          // This new record carries exactly one invoice, so the sync is a confirmation
          // rather than a correction — but it keeps every path that creates an invoice
          // going through the same derivation, which is what stops the columns drifting
          // again the next time one of these paths changes.
          await syncStudentFeesFromInvoices(newSid);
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

// POST /students/:id/documents — upload one named document for a student (max 5MB).
// Adding a document is filling in NEW data, so it needs Update Students — not the
// stronger Edit Student Records, which stays required for deleting documents.
router.post('/:id/documents', requirePerm('update_students'), _docMw, async (req, res) => {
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
        let admDate = todayIST();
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

          // NO automatic email — mirrors the single-create flow. An import of 50 rows
          // used to fire 50 credentials emails before anyone had seen whether the
          // spreadsheet was clean, and a spreadsheet is exactly where a mistyped
          // address or a duplicated person shows up. Credentials go out one student at
          // a time from the profile (POST /:id/send-credentials), after the import has
          // been checked.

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

// DELETE /students/:id — gated by the "Delete Students" checkbox (delete_students)
// in the User Roles matrix (was hard-locked to admin before; admins always pass).
// Hard-deletes one student record and every dependent row that hangs off it
// (attendance, submissions, certificates, installments, invoices, enrolments)
// because the FKs are NO ACTION, so the children must be removed first. If the
// underlying login account has no other student records left afterwards, that
// account (and its documents) is removed too. This is irreversible — the frontend
// shows the Delete button only with the permission, behind a typed confirmation.
router.delete('/:id', requirePerm('delete_students'), async (req, res) => {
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

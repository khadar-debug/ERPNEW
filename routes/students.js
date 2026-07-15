const express = require('express');
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');
const { trainerScope, inClause } = require('../middleware/trainer-scope');
const { centerScopeIds } = require('../middleware/center-scope');
const { getRoleSettings, createApprovalRequest } = require('../middleware/role-settings');
const { getAttendanceStats } = require('../lib/attendance-stats');
const pdfDocs = require('../pdf-docs');
const notify = require('../notifications');
const router = express.Router();
router.use(authenticate);

function validate(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) { res.status(400).json({ error: errors.array()[0].msg }); return false; }
  return true;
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
    res.json({ ...s, ...(await getAttPct(s.id, s.batch_id)), installments, recent_attendance: attendance });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/',
  requirePerm('edit_records'),
  body('name').trim().notEmpty().withMessage('Name is required'),
  body('email').optional({ nullable: true, checkFalsy: true }).isEmail().normalizeEmail().withMessage('Invalid email format'),
  body('batch_id').optional({ nullable: true }),
  body('phone').optional({ nullable: true, checkFalsy: true }),
  body('total_fee').optional().isFloat({ min: 0 }).withMessage('Fee must be a positive number'),
  async (req, res) => {
  if (!validate(req, res)) return;
  try {
    let { name, email, phone, batch_id, center_id, total_fee, fee_plan, admission_date, parent_phone, address,
      base_fee, manual_discount, manual_discount_type, gst_applied, course_name } = req.body;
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
    const existing = await db.prepare('SELECT id FROM users WHERE email=?').get(email);
    if (existing) {
      userId = existing.id;
    } else {
      const userCode = await require('../codegen').resolveCode({ table: 'users', prefix: name, provided: null, fromName: true });
      const userRes = await db.prepare("INSERT INTO users (name,email,password_hash,role,user_code) VALUES (?,?,?,'student',?)").run(
        name, email, bcrypt.hashSync('student123', 10), userCode
      );
      userId = userRes.lastInsertRowid;
    }
    // Auto-generate student code: STU + YYMMDD + running count (e.g. STU260714145).
    // A manually-supplied unique student_code is respected as an override.
    const code = await require('../codegen').resolveCode({
      table: 'students', prefix: name, provided: req.body.student_code, fromName: true
    });
    const admDate = admission_date || new Date().toISOString().slice(0, 10);
    const plan = fee_plan || '3-installment';
    const stuRes = await db.prepare(
      `INSERT INTO students (student_code,user_id,batch_id,center_id,phone,total_fee,fee_plan,admission_date,parent_phone,
        base_fee,center_discount_amount,manual_discount_amount,gst_applied,gst_amount)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(code, userId, batch_id||null, center_id||null, phone||null, total_fee||null, plan, admDate, parent_phone||null,
      feeBreakup.base||null, feeBreakup.centerDisc||0, feeBreakup.manualDisc||0, feeBreakup.gstApplied||0, feeBreakup.gstAmt||0);
    const stuId = stuRes.lastInsertRowid;
    if (batch_id) {
      await db.prepare("INSERT INTO enrollments (student_id,batch_id,status) VALUES (?,?,'active') ON CONFLICT (student_id,batch_id) DO NOTHING").run(stuId, batch_id);
    }
    // Auto-generate installments based on fee_plan (built from the NET payable in total_fee)
    if (total_fee && plan !== 'no-fee') {
      const planCounts = { 'lump-sum': 1, '3-installment': 3, '6-installment': 6 };
      const numInst = planCounts[plan] || 1;
      const feeWithExtra = plan === '6-installment' ? total_fee * 1.03 : total_fee;
      const baseAmt = Math.round(feeWithExtra / numInst);
      const insertInst = db.prepare('INSERT INTO installments (student_id, installment_number, amount, due_date, status) VALUES (?,?,?,?,?)');
      for (let i = 0; i < numInst; i++) {
        const due = new Date(admDate);
        due.setMonth(due.getMonth() + i);
        await insertInst.run(stuId, i + 1, baseAmt, due.toISOString().slice(0, 10), 'pending');
      }
    }
    // Raise an invoice for this admission (only when a fee was actually charged)
    let invoice = null;
    if (feeBreakup.base > 0) {
      const invNo = await nextInvoiceNumber();
      const due = new Date(admDate); due.setDate(due.getDate() + 7);
      const dueDate = due.toISOString().slice(0, 10);
      await db.prepare(
        `INSERT INTO invoices (invoice_number,student_id,center_id,course_name,base_fee,
          center_discount_amount,manual_discount_amount,discount_total,taxable_amount,
          gst_applied,gst_amount,total,fee_plan,invoice_date,due_date)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(invNo, stuId, center_id||null, course_name||null, feeBreakup.base,
        feeBreakup.centerDisc, feeBreakup.manualDisc, feeBreakup.discTotal, feeBreakup.taxable,
        feeBreakup.gstApplied, feeBreakup.gstAmt, feeBreakup.total, plan, admDate, dueDate);
      invoice = { invoice_number: invNo, invoice_date: admDate, due_date: dueDate, ...feeBreakup };
    }
    // Welcome email with credentials — only when a real email was supplied
    // (auto-generated @rooman.local addresses have no real inbox). Fire-and-forget.
    if (realEmailProvided) {
      try {
        const loginUrl = (req.headers.origin || ('http://' + req.headers.host)) || '';
        notify.sendWelcomeCredentials({ to: email, name, role: 'Student', password: 'student123', loginUrl });
      } catch (e) { /* non-fatal */ }
    }
    res.status(201).json({ id: stuId, student_code: code, email, invoice, fee_breakup: feeBreakup, message: 'Student added. Default password: student123' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /students/invoice/:invoiceNumber — full invoice for rendering/reprinting,
// joined with student name + the center's saved bank details.
router.get('/invoice/:invoiceNumber', async (req, res) => {
  try {
    const inv = await db.prepare(`
      SELECT inv.*, u.name AS student_name, s.student_code, s.phone AS student_phone, s.admission_date,
        u.email AS student_email,
        ctr.name AS center_name, ctr.code AS center_code, ctr.city AS center_city, ctr.state AS center_state,
        ctr.bank_name, ctr.bank_account_name, ctr.bank_account_number, ctr.bank_ifsc, ctr.bank_upi
      FROM invoices inv
      JOIN students s ON inv.student_id = s.id
      JOIN users u ON s.user_id = u.id
      LEFT JOIN centers ctr ON inv.center_id = ctr.id
      WHERE inv.invoice_number = ?`).get(req.params.invoiceNumber);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    // Installment schedule for this student
    inv.installments = await db.prepare('SELECT installment_number, amount, due_date, status FROM installments WHERE student_id=? ORDER BY installment_number').all(inv.student_id);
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

router.put('/:id', requirePerm('edit_records'), async (req, res) => {
  try {
    const { name, email, phone, batch_id, center_id, total_fee, admission_date, status } = req.body;
    // Update name/email in users table
    const stu = await db.prepare('SELECT user_id, batch_id FROM students WHERE id=?').get(req.params.id);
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
    // Return updated record so front-end can verify
    const updated = await db.prepare(`SELECT s.*, u.name, b.name as batch_name, ctr.name as center_name
      FROM students s JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE s.id=?`).get(req.params.id);
    res.json({ message: 'Updated', student: updated });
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

module.exports = router;

const express = require('express');
const crypto = require('crypto');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');
const notify = require('../notifications');
const pdfDocs = require('../pdf-docs');
const { centerScopeIds } = require('../middleware/center-scope');
const { inClause } = require('../middleware/trainer-scope');
const router = express.Router();
router.use(authenticate);

// Build optional Fees & Dues filter clauses (all optional, additive).
// dateCol is the column the date-range applies to (due_date vs paid_date).
// Appends `?`-placeholder clauses to `params` and returns the SQL string.
function feeFilters(query, params, dateCol) {
  let sql = '';
  if (query.center_id) { sql += ' AND s.center_id=?'; params.push(query.center_id); }
  if (query.batch_id)  { sql += ' AND s.batch_id=?';  params.push(query.batch_id); }
  if (query.course_id) { sql += ' AND b.course_id=?'; params.push(query.course_id); }
  if (query.status)    { sql += ' AND i.status=?';    params.push(query.status); }
  if (query.start && dateCol) { sql += ' AND ' + dateCol + '::date >= ?'; params.push(query.start); }
  if (query.end && dateCol)   { sql += ' AND ' + dateCol + '::date <= ?'; params.push(query.end); }
  return sql;
}

async function nextReceiptNumber() {
  const year = new Date().getFullYear();
  const last = await db.prepare("SELECT receipt_number FROM installments WHERE receipt_number LIKE ? ORDER BY receipt_number DESC LIMIT 1").get(`REC-${year}-%`);
  const seq = last ? parseInt(last.receipt_number.split('-')[2]) + 1 : 1;
  return `REC-${year}-${String(seq).padStart(3,'0')}`;
}

router.get('/summary', async (req, res) => {
  try {
    const thisMonth = new Date().toISOString().slice(0,7);
    const totalDue = (await db.prepare("SELECT SUM(amount) as t FROM installments WHERE status IN ('pending','overdue')").get()).t || 0;
    const totalCollected = (await db.prepare("SELECT SUM(amount) as t FROM installments WHERE status='paid' AND to_char(paid_date::date,'YYYY-MM')=to_char(CURRENT_DATE,'YYYY-MM')").get()).t || 0;
    const overdueCount = (await db.prepare("SELECT COUNT(DISTINCT student_id) as c FROM installments WHERE status='overdue'").get()).c;
    const pendingCount = (await db.prepare("SELECT COUNT(*) as c FROM installments WHERE status='pending'").get()).c;
    res.json({ total_due: totalDue, collected_this_month: totalCollected, overdue_count: overdueCount, pending_count: pendingCount });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/installments', async (req, res) => {
  try {
    const { student_id } = req.query;
    let q = `SELECT i.*, u.name as student_name, s.student_code, s.center_id, s.batch_id,
        b.name as batch_name, b.course_id, co.name as course_name, ctr.name as center_name
      FROM installments i
      JOIN students s ON i.student_id=s.id
      JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses co ON b.course_id=co.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE 1=1`;
    const params = [];
    if (student_id) { q += ' AND i.student_id=?'; params.push(student_id); }
    if (req.user.role === 'student') {
      const stu = await db.prepare('SELECT id FROM students WHERE user_id=?').get(req.user.id);
      if (stu) { q += ' AND i.student_id=?'; params.push(stu.id); }
    }
    q += feeFilters(req.query, params, 'i.due_date');
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) { q += ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
    q += ' ORDER BY i.due_date DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/overdue', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    await db.prepare("UPDATE installments SET status='overdue' WHERE status='pending' AND due_date<?").run(today);
    const centerIds = await centerScopeIds(req.user);
    const params = [];
    let q = `
      SELECT i.*, u.name as student_name, s.student_code, s.parent_phone,
        s.center_id, s.batch_id, b.name as batch_name, b.course_id,
        co.name as course_name, ctr.name as center_name,
        (CURRENT_DATE - i.due_date::date) as days_overdue
      FROM installments i
      JOIN students s ON i.student_id=s.id
      JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses co ON b.course_id=co.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE i.status='overdue'`;
    // status is fixed to 'overdue' on this tab; ignore any status filter here.
    const q2 = Object.assign({}, req.query); delete q2.status;
    q += feeFilters(q2, params, 'i.due_date');
    if (centerIds) { q += ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
    q += ' ORDER BY i.due_date';
    const rows = await db.prepare(q).all(...params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/installments/:id/remind', async (req, res) => {
  try {
    const i = await db.prepare(`SELECT inst.*, u.name as student_name, s.phone, s.parent_phone
      FROM installments inst JOIN students s ON inst.student_id=s.id JOIN users u ON s.user_id=u.id WHERE inst.id=?`).get(req.params.id);
    if (!i) return res.status(404).json({ error: 'Installment not found' });
    const phone = i.phone || i.parent_phone;
    if (!phone) return res.status(400).json({ error: 'No phone number for this student' });
    const message = `Dear ${i.student_name}, your fee installment #${i.installment_number} of ₹${Number(i.amount).toLocaleString('en-IN')} was due on ${i.due_date}. Please make the payment at the earliest to avoid penalties.`;
    const r = await notify.sendWhatsAppText(phone, message);
    if (r.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
    if (r.error || r.ok !== true) return res.status(502).json({ error: 'WhatsApp send failed: ' + (r.error || r.info || 'Contact may need to message us first — WhatsApp requires an open 24h session for free-text messages') });
    res.json({ message: 'WhatsApp reminder sent to ' + i.student_name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /fees/wati-templates — Meta-APPROVED WhatsApp templates (deliver anytime,
// unlike free-text session messages which need an open 24h window with the contact)
router.get('/wati-templates', async (req, res) => {
  try {
    if (!process.env.WATI_API_URL || !process.env.WATI_API_TOKEN) return res.status(400).json({ error: 'WhatsApp (WATI) is not configured' });
    res.json(await notify.listWatiApprovedTemplates());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fees/installments/:id/remind-template — send an APPROVED WATI template as
// the fee reminder. Works outside the 24h window, unlike /remind (free-text session).
router.post('/installments/:id/remind-template', async (req, res) => {
  try {
    const i = await db.prepare(`SELECT inst.*, u.name as student_name, s.phone, s.parent_phone
      FROM installments inst JOIN students s ON inst.student_id=s.id JOIN users u ON s.user_id=u.id WHERE inst.id=?`).get(req.params.id);
    if (!i) return res.status(404).json({ error: 'Installment not found' });
    const phone = i.phone || i.parent_phone;
    if (!phone) return res.status(400).json({ error: 'No phone number for this student' });
    const { template_name, params } = req.body;
    if (!template_name) return res.status(400).json({ error: 'template_name is required' });
    // Only allow APPROVED templates — anything else is silently rejected by Meta.
    const approved = await notify.listWatiApprovedTemplates();
    const tpl = approved.find(t => t.name === template_name);
    if (!tpl) return res.status(400).json({ error: 'Template "' + template_name + '" is not an APPROVED WhatsApp template' });
    const r = await notify.sendWhatsApp(phone, template_name, params && typeof params === 'object' ? params : []);
    if (r.skipped) return res.status(400).json({ error: 'WhatsApp is not configured (missing WATI credentials)' });
    if (r.error || r.ok !== true) return res.status(502).json({ error: 'WhatsApp template NOT sent: ' + (r.error || r.info || 'WATI rejected the send') });
    res.json({ message: 'WhatsApp reminder sent to ' + i.student_name });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/installments/:id/pay', requirePerm('edit_fees'), async (req, res) => {
  try {
    const { payment_mode, reference_number, paid_date } = req.body;
    const receipt = await nextReceiptNumber();
    const today = paid_date || new Date().toISOString().split('T')[0];
    await db.prepare("UPDATE installments SET status='paid', payment_mode=?, reference_number=?, paid_date=?, receipt_number=? WHERE id=?").run(payment_mode || 'cash', reference_number || '', today, receipt, req.params.id);
    const inst = await db.prepare(`SELECT i.*, u.name as student_name, s.parent_phone, u.email as student_email
      FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id WHERE i.id=?`).get(req.params.id);
    if (inst && inst.parent_phone) {
      notify.notifyPaymentReceived({ studentName: inst.student_name, parentPhone: inst.parent_phone, studentEmail: inst.student_email || '', amount: inst.amount, receiptNumber: receipt, paidDate: today }).catch(() => {});
    }
    res.json({ message: 'Payment recorded', receipt_number: receipt, installment: inst });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fees/installments/:id/cancel — VOID a receipt (never delete a financial
// document). The paid installment row is kept intact for the audit trail; we only
// flip is_cancelled and record the reason + timestamp. A revised payment is then
// recorded separately, generating a fresh receipt number.
router.post('/installments/:id/cancel', requirePerm('edit_fees'), async (req, res) => {
  try {
    const reason = (req.body && req.body.reason ? String(req.body.reason) : '').trim();
    if (!reason) return res.status(400).json({ error: 'A cancellation reason is required' });
    const inst = await db.prepare('SELECT id, status, is_cancelled FROM installments WHERE id=?').get(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Receipt not found' });
    if (inst.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be cancelled' });
    if (Number(inst.is_cancelled) === 1) return res.status(400).json({ error: 'This receipt is already cancelled' });
    await db.prepare(
      "UPDATE installments SET is_cancelled=1, cancelled_reason=?, cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?"
    ).run(reason, req.params.id);
    // Keep the student informed: email a plain cancellation notice (no PDF needed).
    // Fire-and-forget + guarded to real inboxes, so mail never blocks the void.
    try {
      const info = await db.prepare(`SELECT i.receipt_number, i.amount, u.name AS student_name, u.email AS student_email
        FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id WHERE i.id=?`).get(req.params.id);
      const to = info && info.student_email;
      if (to && !/@rooman\.local$/i.test(to)) {
        const html = `<p>Dear ${info.student_name || 'Student'},</p>
          <p>This is to inform you that your payment receipt <strong>${info.receipt_number || ''}</strong>` +
          ` (₹${Number(info.amount||0).toLocaleString('en-IN')}) has been <strong>cancelled</strong>.</p>
          <p><strong>Reason:</strong> ${reason}</p>
          <p>If a revised receipt applies, it will be issued separately. For any queries, write to accounts@rooman.net.</p>
          <br><p>— Rooman Technologies</p>`;
        notify.sendEmail(to, `Payment Receipt Cancelled — ${info.receipt_number || ''}`, html).catch(() => {});
      }
    } catch (_) { /* non-fatal: cancellation already saved */ }
    res.json({ success: true, message: 'Receipt cancelled' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fees/installments/:id/revise — issue a REVISED receipt after a cancellation.
// The original (cancelled) installment is left untouched for the audit trail. We
// create a NEW installment row for the same student/slot, link it back to the
// cancelled one via cancels_installment_id, and immediately mark it paid with a
// fresh, next-in-sequence receipt number.
router.post('/installments/:id/revise', requirePerm('edit_fees'), async (req, res) => {
  try {
    const { payment_mode, reference_number, paid_date, amount } = req.body;
    const orig = await db.prepare('SELECT * FROM installments WHERE id=?').get(req.params.id);
    if (!orig) return res.status(404).json({ error: 'Original receipt not found' });
    if (Number(orig.is_cancelled) !== 1) {
      return res.status(400).json({ error: 'The original receipt must be cancelled before a revised payment can be issued' });
    }
    const receipt = await nextReceiptNumber();
    const today = paid_date || new Date().toISOString().split('T')[0];
    const newAmt = (amount != null && !isNaN(Number(amount))) ? Math.round(Number(amount)) : orig.amount;
    // Reuse the SAME schedule slot: resolve the chain ROOT so every correction in a
    // cancel-and-reissue chain shares ONE installment_number, even after several
    // revisions. Without this the number drifts (1 -> 2 -> 3) and the same payment
    // looks like multiple installments. Walk up cancels_installment_id to the origin.
    let slotNum = orig.installment_number;
    { let cur = orig, guard = 0;
      while (cur && cur.cancels_installment_id != null && guard < 1000) {
        const parent = await db.prepare('SELECT id, installment_number, cancels_installment_id FROM installments WHERE id=?').get(cur.cancels_installment_id);
        if (!parent) break; cur = parent; guard++;
      }
      if (cur && cur.installment_number != null) slotNum = cur.installment_number;
    }
    const row = await db.prepare(
      `INSERT INTO installments
         (student_id, installment_number, amount, due_date, paid_date, payment_mode,
          reference_number, receipt_number, status, is_cancelled, cancels_installment_id, invoice_id)
       VALUES (?,?,?,?,?,?,?,?, 'paid', 0, ?, ?) RETURNING id`
    ).get(orig.student_id, slotNum, newAmt, orig.due_date, today,
      payment_mode || 'cash', reference_number || '', receipt, orig.id, orig.invoice_id != null ? orig.invoice_id : null);
    const inst = await db.prepare(`SELECT i.*, u.name as student_name, s.parent_phone, u.email as student_email
      FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id WHERE i.id=?`).get(row.id);
    if (inst && inst.parent_phone) {
      notify.notifyPaymentReceived({ studentName: inst.student_name, parentPhone: inst.parent_phone, studentEmail: inst.student_email || '', amount: inst.amount, receiptNumber: receipt, paidDate: today }).catch(() => {});
    }
    // Email the student their REVISED receipt with the PDF attached. Per policy, only
    // send when the PDF can actually be built (Chrome available); otherwise skip the
    // email silently — the portal already reflects the revised receipt either way.
    (async () => {
      try {
        const to = inst && inst.student_email;
        if (!to || /@rooman\.local$/i.test(to)) return;               // no real inbox
        const recOut = await pdfDocs.buildReceiptPdf(row.id).catch(() => null);
        if (!recOut) return;                                          // skip email if no PDF
        const html = `<p>Dear ${inst.student_name || 'Student'},</p>
          <p>Please find attached your <strong>revised payment receipt ${receipt}</strong>` +
          ` (₹${Number(inst.amount||0).toLocaleString('en-IN')}), issued to replace a cancelled receipt.</p>
          <p>Keep this document for your records. For any queries, write to accounts@rooman.net.</p>
          <br><p>— Rooman Technologies</p>`;
        notify.sendEmail(to, `Your Revised Payment Receipt — ${receipt}`, html,
          [{ filename: recOut.filename, content: recOut.buffer, contentType: 'application/pdf' }]).catch(() => {});
      } catch (_) { /* non-fatal: revised payment already saved */ }
    })();
    res.json({ message: 'Revised payment recorded', receipt_number: receipt, id: row.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /fees/installments/:id/payment-details — EDIT a receipt in place: correct the
// payment MODE, REFERENCE/UTR, or DATE only. The amount is never touched here (to change
// an amount, void the receipt and record a revised one). Admin + Coordinator.
router.put('/installments/:id/payment-details', requirePerm('edit_fees'), async (req, res) => {
  try {
    const { payment_mode, reference_number, paid_date } = req.body || {};
    const inst = await db.prepare('SELECT id, status, is_cancelled, is_refunded FROM installments WHERE id=?').get(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Receipt not found' });
    if (inst.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be edited' });
    if (Number(inst.is_cancelled) === 1) return res.status(400).json({ error: 'A cancelled receipt cannot be edited' });
    if (Number(inst.is_refunded) === 1) return res.status(400).json({ error: 'A refunded receipt cannot be edited' });
    const sets = [], vals = [];
    if (payment_mode != null) { sets.push('payment_mode=?'); vals.push(String(payment_mode)); }
    if (reference_number != null) { sets.push('reference_number=?'); vals.push(String(reference_number)); }
    if (paid_date) { sets.push('paid_date=?'); vals.push(String(paid_date)); }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id);
    await db.prepare('UPDATE installments SET ' + sets.join(', ') + ' WHERE id=?').run(...vals);
    const row = await db.prepare('SELECT * FROM installments WHERE id=?').get(req.params.id);
    res.json({ message: 'Payment details updated', installment: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /fees/installments/:id — EDIT an UNPAID installment's schedule: amount, due date,
// discount, and notes. Paid/cancelled/refunded rows are locked (mirrors Zoho Books, which
// freezes a line once money is applied). To change a paid row, void it and re-record.
// Admin + Coordinator.
router.put('/installments/:id', requirePerm('edit_fees'), async (req, res) => {
  try {
    const { amount, due_date, discount, notes } = req.body || {};
    const inst = await db.prepare('SELECT * FROM installments WHERE id=?').get(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Installment not found' });
    if (inst.status === 'paid') return res.status(400).json({ error: 'Cannot edit a paid installment. Void the payment first, then edit.' });
    if (Number(inst.is_cancelled) === 1) return res.status(400).json({ error: 'A cancelled installment cannot be edited' });
    const newAmount = (amount != null && !isNaN(Number(amount))) ? Math.round(Number(amount)) : inst.amount;
    if (newAmount <= 0) return res.status(400).json({ error: 'Amount must be greater than zero' });
    const newDiscount = (discount != null && !isNaN(Number(discount))) ? Math.round(Number(discount)) : (inst.discount || 0);
    if (newDiscount < 0) return res.status(400).json({ error: 'Discount cannot be negative' });
    const newDue = (due_date && String(due_date).trim()) ? String(due_date).trim() : inst.due_date;
    const newNotes = (notes != null) ? String(notes) : (inst.notes || null);
    await db.prepare('UPDATE installments SET amount=?, discount=?, due_date=?, notes=? WHERE id=?')
      .run(newAmount, newDiscount, newDue, newNotes, req.params.id);
    // If the (now past-dated) row was pending, or a future date makes an overdue row current,
    // keep the status honest against today's date.
    const today = new Date().toISOString().split('T')[0];
    if (inst.status === 'pending' || inst.status === 'overdue') {
      const corrected = (newDue < today) ? 'overdue' : 'pending';
      if (corrected !== inst.status) await db.prepare('UPDATE installments SET status=? WHERE id=?').run(corrected, req.params.id);
    }
    const row = await db.prepare('SELECT * FROM installments WHERE id=?').get(req.params.id);
    res.json({ message: 'Installment updated', installment: row });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fees/installments/:id/refund — mark a paid receipt as REFUNDED (money returned).
// The record is KEPT for audit (status stays 'paid', is_refunded=1), so it still lists in
// Payment History with a REFUNDED badge. The parent is notified by WhatsApp. The actual
// money movement must ALSO be recorded in Zoho Books. Admin only.
router.post('/installments/:id/refund', requireRole('admin'), async (req, res) => {
  try {
    const reason = (req.body && req.body.reason ? String(req.body.reason) : '').trim();
    if (!reason) return res.status(400).json({ error: 'A refund reason is required' });
    const inst = await db.prepare(`SELECT i.*, u.name AS student_name, s.parent_phone, u.email AS student_email
      FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id WHERE i.id=?`).get(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Receipt not found' });
    if (inst.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be refunded' });
    if (Number(inst.is_cancelled) === 1) return res.status(400).json({ error: 'A cancelled receipt cannot be refunded' });
    if (Number(inst.is_refunded) === 1) return res.status(400).json({ error: 'This receipt is already refunded' });
    await db.prepare("UPDATE installments SET is_refunded=1, refund_reason=?, refunded_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(reason, req.params.id);
    // Notify the parent by WhatsApp (free-text; needs an open 24h session). Non-blocking,
    // but we report the outcome so the UI can tell the user whether it actually sent.
    let waSent = false, waInfo = '';
    if (inst.parent_phone) {
      const amt = Number(inst.amount || 0).toLocaleString('en-IN');
      const msg = `Dear ${inst.student_name || 'Student'}, a refund of \u20B9${amt} against receipt ${inst.receipt_number || ''} has been processed. Reason: ${reason}. \u2014 Rooman Technologies`;
      try { const r = await notify.sendWhatsAppText(inst.parent_phone, msg); waSent = !!(r && r.ok === true); if (!waSent) waInfo = (r && (r.error || r.info)) || 'WhatsApp not delivered (parent may need to message us first)'; }
      catch (e) { waInfo = e.message; }
    } else { waInfo = 'No parent phone on file'; }
    // Email a plain refund notice too (guarded to real inboxes; fire-and-forget).
    try {
      const to = inst.student_email;
      if (to && !/@rooman\.local$/i.test(to)) {
        const html = `<p>Dear ${inst.student_name || 'Student'},</p>
          <p>This is to confirm that a <strong>refund of \u20B9${Number(inst.amount || 0).toLocaleString('en-IN')}</strong> against receipt <strong>${inst.receipt_number || ''}</strong> has been processed.</p>
          <p><strong>Reason:</strong> ${reason}</p>
          <p>For any queries, write to accounts@rooman.net.</p><br><p>\u2014 Rooman Technologies</p>`;
        notify.sendEmail(to, `Refund Processed \u2014 ${inst.receipt_number || ''}`, html).catch(() => {});
      }
    } catch (_) { /* non-fatal: refund already saved */ }
    res.json({ success: true, message: 'Refund recorded', whatsapp_sent: waSent, whatsapp_info: waInfo });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fees/installments/:id/delete — payment recorded in error / money never received.
// We NEVER hard-delete a financial row: the receipt is VOIDED (kept for audit) and a fresh
// PENDING installment is opened for the same slot so the amount is owed again. Admin only.
router.post('/installments/:id/delete', requireRole('admin'), async (req, res) => {
  try {
    const reason = ((req.body && req.body.reason ? String(req.body.reason) : '').trim()) || 'Payment deleted \u2014 recorded in error / not received';
    const orig = await db.prepare('SELECT * FROM installments WHERE id=?').get(req.params.id);
    if (!orig) return res.status(404).json({ error: 'Payment not found' });
    if (orig.status !== 'paid') return res.status(400).json({ error: 'Only a paid receipt can be deleted' });
    if (Number(orig.is_cancelled) === 1) return res.status(400).json({ error: 'This receipt is already voided' });
    // 1) Void the paid receipt (kept on record for the audit trail).
    await db.prepare("UPDATE installments SET is_cancelled=1, cancelled_reason=?, cancelled_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(reason, req.params.id);
    // 2) Resolve the schedule slot (chain root) and re-open a fresh PENDING installment so
    //    the money is owed again. Linked back via cancels_installment_id so the void receipt
    //    reads as superseded (no stray "Record Revised Payment" offered on it).
    let slotNum = orig.installment_number;
    { let cur = orig, guard = 0;
      while (cur && cur.cancels_installment_id != null && guard < 1000) {
        const parent = await db.prepare('SELECT id, installment_number, cancels_installment_id FROM installments WHERE id=?').get(cur.cancels_installment_id);
        if (!parent) break; cur = parent; guard++;
      }
      if (cur && cur.installment_number != null) slotNum = cur.installment_number;
    }
    const row = await db.prepare(
      `INSERT INTO installments (student_id, installment_number, amount, due_date, status, is_cancelled, cancels_installment_id, invoice_id)
       VALUES (?,?,?,?, 'pending', 0, ?, ?) RETURNING id`
    ).get(orig.student_id, slotNum, orig.amount, orig.due_date, req.params.id, orig.invoice_id != null ? orig.invoice_id : null);
    res.json({ success: true, message: 'Payment deleted; installment reopened as pending', new_installment_id: row.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /fees/receipt/:id — full receipt data for a single installment
router.get('/receipt/:id', async (req, res) => {
  try {
    const inst = await db.prepare(`
      SELECT i.*,
        u.name as student_name, s.student_code, s.phone as student_phone,
        u.email as student_email,
        b.name as batch_name, b.mode as batch_mode,
        co.name as course_name, co.duration_months,
        ctr.name as center_name,
        COALESCE(
          (SELECT invoice_number FROM invoices WHERE id = i.invoice_id),
          (SELECT invoice_number FROM invoices WHERE student_id=i.student_id
             ORDER BY COALESCE(is_cancelled,0) ASC, id DESC LIMIT 1)
        ) as invoice_number,
        (SELECT SUM(amount) FROM installments WHERE student_id=i.student_id AND status='paid' AND COALESCE(is_cancelled,0)=0) as total_paid,
        (SELECT SUM(amount) FROM installments WHERE student_id=i.student_id AND status IN ('pending','overdue')) as total_due,
        (SELECT COUNT(*) FROM installments WHERE student_id=i.student_id AND status IN ('pending','overdue')) as installments_remaining
      FROM installments i
      JOIN students s ON i.student_id=s.id
      JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses co ON b.course_id=co.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE i.id=?`).get(req.params.id);
    if (!inst) return res.status(404).json({ error: 'Installment not found' });
    res.json(inst);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /fees/receipt/:id/pdf — render the payment receipt as a real PDF.
// Inline by default (opens in a tab, downloadable); ?dl=1 forces download.
router.get('/receipt/:id/pdf', async (req, res) => {
  try {
    const out = await pdfDocs.buildReceiptPdf(req.params.id);
    if (!out) return res.status(404).json({ error: 'Receipt not found' });
    const disp = req.query.dl ? 'attachment' : 'inline';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disp}; filename="${out.filename}"`);
    res.send(out.buffer);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /fees/invoice/:student_id — latest admission invoice for a student (lookup by
// student id so Fees/Student UIs can open Invoice without already knowing INV-…).
router.get('/invoice/:student_id', async (req, res) => {
  try {
    const studentId = req.params.student_id;
    const stu = await db.prepare('SELECT id FROM students WHERE id=?').get(studentId);
    if (!stu) return res.status(404).json({ error: 'Student not found' });
    // Prefer the latest VALID (non-cancelled) invoice; fall back to the newest overall
    // (so a student whose only invoice was voided still opens — showing its VOID state).
    const inv = await db.prepare(`
      SELECT inv.invoice_number, inv.invoice_date, inv.due_date, inv.total, inv.fee_plan,
        inv.course_name, inv.student_id, inv.is_cancelled, inv.cancelled_reason, inv.cancelled_at
      FROM invoices inv
      WHERE inv.student_id=?
      ORDER BY COALESCE(inv.is_cancelled,0) ASC, inv.id DESC LIMIT 1`).get(studentId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found for this student' });
    // Only VALID (non-cancelled) paid installments count toward the amount paid.
    const paid = (await db.prepare(
      "SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=0"
    ).get(studentId)).t || 0;
    const due = (await db.prepare(
      "SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status IN ('pending','overdue')"
    ).get(studentId)).t || 0;
    // Cancelled payments are surfaced separately (transparency, not counted as paid).
    const cancelled = (await db.prepare(
      "SELECT COALESCE(SUM(amount),0) AS t FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=1"
    ).get(studentId)).t || 0;
    // All installment rows for this student so the invoice modal can list them
    // (including cancelled ones, flagged for VOID display).
    const installments = await db.prepare(
      `SELECT id, installment_number, amount, due_date, paid_date, status, payment_mode,
              reference_number, receipt_number, is_cancelled, cancelled_reason, cancelled_at, cancels_installment_id
       FROM installments WHERE student_id=? ORDER BY installment_number`).all(studentId);
    res.json({ ...inv, amount_paid: Number(paid), balance_due: Number(due),
      cancelled_amount: Number(cancelled), installments });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/payment-history', async (req, res) => {
  try {
    const params = [];
    let q = `SELECT i.*, u.name as student_name, s.student_code,
        s.center_id, s.batch_id, b.name as batch_name, b.course_id,
        co.name as course_name, ctr.name as center_name
      FROM installments i
      JOIN students s ON i.student_id=s.id
      JOIN users u ON s.user_id=u.id
      LEFT JOIN batches b ON s.batch_id=b.id
      LEFT JOIN courses co ON b.course_id=co.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE i.status='paid'`;
    // NOTE: cancelled receipts keep status='paid' (with is_cancelled=1), so they are
    // already included here and render struck-through with a VOID badge in the UI.
    // status is fixed to 'paid' on this tab; ignore any status filter here.
    const q2 = Object.assign({}, req.query); delete q2.status;
    q += feeFilters(q2, params, 'i.paid_date');
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) { q += ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
    q += ' ORDER BY i.paid_date DESC LIMIT 200';
    const rows = await db.prepare(q).all(...params);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /fees/all-invoices — every invoice, serial-wise by invoice number.
// One row per invoice number (latest revision only, so revisions do not duplicate).
router.get('/all-invoices', async (req, res) => {
  try {
    const params = [];
    let scope = '';
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) { scope = ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
    const q = `
      SELECT * FROM (
        SELECT DISTINCT ON (inv.invoice_number)
          inv.invoice_number, inv.revision, inv.invoice_date, inv.due_date,
          inv.total, inv.fee_plan, inv.course_name, inv.is_cancelled, inv.student_id,
          u.name AS student_name, s.student_code, ctr.name AS center_name
        FROM invoices inv
        JOIN students s ON inv.student_id=s.id
        JOIN users u ON s.user_id=u.id
        LEFT JOIN centers ctr ON inv.center_id=ctr.id
        WHERE 1=1${scope}
        ORDER BY inv.invoice_number, inv.revision DESC
      ) t ORDER BY t.invoice_number ASC`;
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /fees/all-receipts — every issued receipt, serial-wise by receipt number.
// (paid installments that carry a receipt number, including VOID/refunded ones.)
router.get('/all-receipts', async (req, res) => {
  try {
    const params = [];
    let q = `SELECT i.id, i.receipt_number, i.installment_number, i.amount, i.paid_date,
        i.payment_mode, i.reference_number, i.is_cancelled, i.is_refunded, i.student_id,
        u.name AS student_name, s.student_code, ctr.name AS center_name
      FROM installments i
      JOIN students s ON i.student_id=s.id
      JOIN users u ON s.user_id=u.id
      LEFT JOIN centers ctr ON s.center_id=ctr.id
      WHERE i.status='paid' AND i.receipt_number IS NOT NULL`;
    const centerIds = await centerScopeIds(req.user);
    if (centerIds) { q += ' AND s.center_id IN (' + inClause(centerIds) + ')'; }
    q += ' ORDER BY i.receipt_number ASC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─────────────────────────────────────────────────────────────────────────────
// STUDENT SELF-SERVICE FEES  (My Fees tab + Razorpay online payment)
// ─────────────────────────────────────────────────────────────────────────────

// Resolve the logged-in student's own DB record; students can only ever act on
// their own fees. Returns null for non-students / unlinked users.
async function currentStudent(user) {
  if (!user || user.role !== 'student') return null;
  return db.prepare('SELECT s.*, u.name AS student_name, u.email AS student_email FROM students s JOIN users u ON s.user_id=u.id WHERE s.user_id=?').get(user.id);
}

// A person may have several student records (one per course admission), all under
// the same login (user_id). Return ALL of them so the student sees every course.
async function currentStudentRecords(user) {
  if (!user || user.role !== 'student') return [];
  return db.prepare('SELECT s.*, u.name AS student_name, u.email AS student_email FROM students s JOIN users u ON s.user_id=u.id WHERE s.user_id=? ORDER BY s.id').all(user.id);
}

// GET /fees/my — everything the student needs for the My Fees page: their fee
// total, what's paid, what's still due, the installment schedule and invoices.
router.get('/my', async (req, res) => {
  try {
    const recs = await currentStudentRecords(req.user);
    if (!recs.length) return res.status(403).json({ error: 'Students only' });
    const today = new Date().toISOString().split('T')[0];
    const ids = recs.map(r => r.id);
    // Flip now-past-due pending installments to overdue across ALL the student's courses.
    await db.prepare("UPDATE installments SET status='overdue' WHERE status='pending' AND due_date<? AND student_id IN (" + inClause(ids) + ")").run(today);

    const courses = [];
    let aggPaid = 0, aggDue = 0, aggFee = 0;
    for (const stu of recs) {
      const installments = await db.prepare(
        `SELECT id, installment_number, amount, due_date, paid_date, status, payment_mode, reference_number, receipt_number,
                is_cancelled, cancelled_reason, cancelled_at, cancels_installment_id
         FROM installments WHERE student_id=? ORDER BY installment_number`).all(stu.id);
      let invoices = [];
      try { invoices = await db.prepare('SELECT invoice_number, invoice_date, total, is_cancelled, cancelled_reason, cancelled_at FROM invoices WHERE student_id=? ORDER BY id DESC').all(stu.id); } catch (e) { invoices = []; }
      const meta = await db.prepare(
        `SELECT b.name AS batch_name, co.name AS course_name
         FROM students s LEFT JOIN batches b ON s.batch_id=b.id LEFT JOIN courses co ON b.course_id=co.id
         WHERE s.id=?`).get(stu.id) || {};
      // Only VALID (non-cancelled) paid installments count toward the student's paid total.
      const paid = installments.filter(i => i.status === 'paid' && Number(i.is_cancelled) !== 1).reduce((a, i) => a + Number(i.amount || 0), 0);
      const due = installments.filter(i => i.status === 'pending' || i.status === 'overdue').reduce((a, i) => a + Number(i.amount || 0), 0);
      aggPaid += paid; aggDue += due; aggFee += Number(stu.total_fee || 0);
      courses.push({
        student_id: stu.id, code: stu.student_code, total_fee: Number(stu.total_fee || 0),
        course_name: meta.course_name || null, batch_name: meta.batch_name || null,
        installments, invoices, total_paid: paid, total_due: due,
      });
    }
    const primary = recs[0];
    res.json({
      // top-level `student` kept for backward compatibility (Razorpay prefill, etc.);
      // total_fee here is the AGGREGATE across all courses.
      student: { id: primary.id, name: primary.student_name, code: primary.student_code, total_fee: aggFee, email: primary.student_email },
      courses,                                   // NEW: one entry per course/admission
      // Legacy single-course fields retained: installments = first course only,
      // invoices = all courses combined, totals = aggregate.
      installments: courses.length ? courses[0].installments : [],
      invoices: courses.reduce((a, c) => a.concat(c.invoices), []),
      total_paid: aggPaid, total_due: aggDue, total_fee: aggFee,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Confirm an installment belongs to the caller (or the caller is staff).
async function assertCanPay(user, installmentId) {
  if (user.role !== 'student') return { ok: true };
  const recs = await currentStudentRecords(user);
  if (!recs.length) return { ok: false, code: 403, error: 'Student record not found' };
  const inst = await db.prepare('SELECT student_id FROM installments WHERE id=?').get(installmentId);
  if (!inst) return { ok: false, code: 404, error: 'Installment not found' };
  // Allow paying an installment that belongs to ANY of the student's course records.
  const mine = recs.some(r => String(r.id) === String(inst.student_id));
  if (!mine) return { ok: false, code: 403, error: 'This installment is not yours' };
  return { ok: true };
}

// POST /fees/installments/:id/create-order — open a Razorpay order for one due.
router.post('/installments/:id/create-order', async (req, res) => {
  try {
    const id = req.params.id;
    const chk = await assertCanPay(req.user, id);
    if (!chk.ok) return res.status(chk.code).json({ error: chk.error });
    const inst = await db.prepare('SELECT * FROM installments WHERE id=?').get(id);
    if (!inst) return res.status(404).json({ error: 'Installment not found' });
    if (inst.status === 'paid') return res.status(400).json({ error: 'This installment is already paid' });
    const keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) return res.status(500).json({ error: 'Online payment is not configured' });
    const amountPaise = Math.round(Number(inst.amount) * 100);
    if (!amountPaise || amountPaise < 100) return res.status(400).json({ error: 'Invalid installment amount' });
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: `inst_${id}`, notes: { installment_id: String(id) } }),
    });
    const order = await rzpRes.json();
    if (!rzpRes.ok) return res.status(502).json({ error: (order && order.error && order.error.description) || 'Failed to create payment order' });
    res.json({ order_id: order.id, amount: amountPaise, currency: 'INR', key_id: keyId, installment_id: id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /fees/installments/:id/verify-payment — verify the Razorpay signature,
// mark the installment paid, then email the receipt + invoice as PDFs.
router.post('/installments/:id/verify-payment', async (req, res) => {
  try {
    const id = req.params.id;
    const chk = await assertCanPay(req.user, id);
    if (!chk.ok) return res.status(chk.code).json({ error: chk.error });
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment confirmation fields' });
    }
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keySecret) return res.status(500).json({ error: 'Online payment is not configured' });
    const expected = crypto.createHmac('sha256', keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    if (expected !== razorpay_signature) return res.status(400).json({ error: 'Payment signature verification failed' });

    const inst0 = await db.prepare('SELECT * FROM installments WHERE id=?').get(id);
    if (!inst0) return res.status(404).json({ error: 'Installment not found' });
    if (inst0.status === 'paid') return res.json({ message: 'Already paid', receipt_number: inst0.receipt_number, emailed: false });

    const receipt = await nextReceiptNumber();
    const today = new Date().toISOString().split('T')[0];
    await db.prepare("UPDATE installments SET status='paid', payment_mode='online', reference_number=?, paid_date=?, receipt_number=? WHERE id=?")
      .run(razorpay_payment_id, today, receipt, id);

    const inst = await db.prepare(`SELECT i.*, u.name as student_name, s.parent_phone, u.email as student_email
      FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id WHERE i.id=?`).get(id);

    // WhatsApp + short confirmation email (existing behaviour).
    notify.notifyPaymentReceived({ studentName: inst.student_name, parentPhone: inst.parent_phone, studentEmail: inst.student_email || '', amount: inst.amount, receiptNumber: receipt, paidDate: today }).catch(() => {});

    // Email the receipt + latest invoice as PDF attachments to the student.
    let emailed = false;
    try {
      const to = inst.student_email;
      if (to && !/@rooman\.local$/i.test(to)) {
        const attachments = [];
        const recOut = await pdfDocs.buildReceiptPdf(id).catch(() => null);
        if (recOut) attachments.push({ filename: recOut.filename, content: recOut.buffer, contentType: 'application/pdf' });
        let invNumber = null;
        try {
          const invRow = await db.prepare('SELECT invoice_number FROM invoices WHERE student_id=? ORDER BY id DESC LIMIT 1').get(inst.student_id);
          if (invRow && invRow.invoice_number) {
            invNumber = invRow.invoice_number;
            const invOut = await pdfDocs.buildInvoicePdf(invNumber).catch(() => null);
            if (invOut) attachments.push({ filename: invOut.filename, content: invOut.buffer, contentType: 'application/pdf' });
          }
        } catch (e) { /* invoice optional */ }
        if (attachments.length) {
          const both = attachments.length > 1;
          const subject = `Your Rooman Payment — Receipt ${receipt}${invNumber && both ? ' & Invoice ' + invNumber : ''}`;
          const html = `<p>Dear ${inst.student_name},</p>
            <p>We have received your payment of <strong>&#8377;${Number(inst.amount).toLocaleString('en-IN')}</strong>. Your ${both ? 'receipt and invoice are' : 'receipt is'} attached as PDF${both ? 's' : ''}.</p>
            <p><strong>Receipt No:</strong> ${receipt}<br><strong>Date:</strong> ${today}</p>
            <p>Keep these documents for your records. For any queries, write to accounts@rooman.net.</p>
            <br><p>&mdash; Rooman Technologies</p>`;
          const r = await notify.sendEmail(to, subject, html, attachments);
          emailed = !(r && (r.skipped || r.error));
        }
      }
    } catch (e) { /* email is non-fatal */ }

    res.json({ message: 'Payment successful', receipt_number: receipt, emailed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

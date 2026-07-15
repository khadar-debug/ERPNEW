const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const notify = require('../notifications');
const pdfDocs = require('../pdf-docs');
const { centerScopeIds } = require('../middleware/center-scope');
const { inClause } = require('../middleware/trainer-scope');
const router = express.Router();
router.use(authenticate);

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
    let q = `SELECT i.*, u.name as student_name, s.student_code FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id WHERE 1=1`;
    const params = [];
    if (student_id) { q += ' AND i.student_id=?'; params.push(student_id); }
    if (req.user.role === 'student') {
      const stu = await db.prepare('SELECT id FROM students WHERE user_id=?').get(req.user.id);
      if (stu) { q += ' AND i.student_id=?'; params.push(stu.id); }
    }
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
    const rows = await db.prepare(`
      SELECT i.*, u.name as student_name, s.student_code, s.parent_phone,
        (CURRENT_DATE - i.due_date::date) as days_overdue
      FROM installments i
      JOIN students s ON i.student_id=s.id
      JOIN users u ON s.user_id=u.id
      WHERE i.status='overdue' ${centerIds ? 'AND s.center_id IN (' + inClause(centerIds) + ')' : ''}
      ORDER BY i.due_date
    `).all();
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

router.put('/installments/:id/pay', requireRole('admin', 'coordinator'), async (req, res) => {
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
        (SELECT SUM(amount) FROM installments WHERE student_id=i.student_id AND status='paid') as total_paid,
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

router.get('/payment-history', async (req, res) => {
  try {
    const rows = await db.prepare(`SELECT i.*, u.name as student_name, s.student_code
      FROM installments i JOIN students s ON i.student_id=s.id JOIN users u ON s.user_id=u.id
      WHERE i.status='paid' ORDER BY i.paid_date DESC LIMIT 50`).all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

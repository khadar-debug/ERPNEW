const express = require('express');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');
const notify = require('../notifications');
const router = express.Router();
router.use(authenticate);

async function getApplicantContact(userId) {
  const u = await db.prepare('SELECT u.email, u.name, s.phone, s.parent_phone FROM users u LEFT JOIN students s ON s.user_id=u.id WHERE u.id=?').get(userId);
  if (!u) return {};
  // For trainers, get phone from trainers table
  const t = await db.prepare('SELECT availability FROM trainers WHERE user_id=?').get(userId);
  return { email: u.email, name: u.name, phone: u.phone || '', parent_phone: u.parent_phone || '' };
}

router.get('/', async (req, res) => {
  try {
    const { status } = req.query;
    let q = `SELECT l.*, u.name as applicant_name FROM leaves l JOIN users u ON l.applicant_id=u.id WHERE 1=1`;
    const params = [];
    if (status) { q += ' AND l.status=?'; params.push(status); }
    if (req.user.role === 'student' || req.user.role === 'trainer') { q += ' AND l.applicant_id=?'; params.push(req.user.id); }
    q += ' ORDER BY l.applied_at DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/', async (req, res) => {
  try {
    const { leave_type, start_date, end_date, reason, applicant_type } = req.body;
    const r = await db.prepare('INSERT INTO leaves (applicant_id,applicant_type,leave_type,start_date,end_date,reason) VALUES (?,?,?,?,?,?)').run(req.user.id, applicant_type || req.user.role, leave_type, start_date, end_date, reason);
    const contact = await getApplicantContact(req.user.id);
    if (contact.phone) notify.notifyLeaveApplied({ applicantName: contact.name, applicantPhone: contact.phone, leaveType: leave_type, startDate: start_date, endDate: end_date }).catch(() => {});
    res.status(201).json({ id: r.lastInsertRowid, message: 'Leave applied successfully' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id/approve', requirePerm('approve_leave'), async (req, res) => {
  try {
    const { substitute_trainer_id, substitute_trainer_id_online } = req.body;
    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(req.params.id);
    await db.prepare("UPDATE leaves SET status='approved', approved_by=?, substitute_trainer_id=?, substitute_trainer_id_online=?, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(req.user.id, substitute_trainer_id || null, substitute_trainer_id_online || null, req.params.id);
    if (leave) {
      const contact = await getApplicantContact(leave.applicant_id);
      if (contact.phone || contact.email) {
        notify.notifyLeaveApproved({ applicantName: contact.name, applicantPhone: contact.phone, applicantEmail: contact.email, startDate: leave.start_date, endDate: leave.end_date }).catch(() => {});
      }
    }
    res.json({ message: 'Leave approved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/:id/reject', requirePerm('approve_leave'), async (req, res) => {
  try {
    const { reason } = req.body;
    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(req.params.id);
    await db.prepare("UPDATE leaves SET status='rejected', rejection_reason=?, approved_by=?, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(reason || 'Rejected by coordinator', req.user.id, req.params.id);
    if (leave) {
      const contact = await getApplicantContact(leave.applicant_id);
      if (contact.phone || contact.email) {
        notify.notifyLeaveRejected({ applicantName: contact.name, applicantPhone: contact.phone, applicantEmail: contact.email, startDate: leave.start_date, endDate: leave.end_date, reason }).catch(() => {});
      }
    }
    res.json({ message: 'Leave rejected' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

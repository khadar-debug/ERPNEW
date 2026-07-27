const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { invalidate } = require('../middleware/role-settings');

// ── Maker-checker approvals ──────────────────────────────────────────────────
// A request is filed here (by the action routes) only when the requester's role
// has the relevant require_approval_* flag turned on. Deciders are admins and
// the oversight roles. When no requests exist, this screen is simply empty — it
// never affects any existing flow.
const APPROVER_ROLES = ['admin', 'center_manager', 'regional_manager', 'coordinator'];

// GET /api/approvals?status=pending&limit=&offset=
router.get('/', [authenticate, requireRole(...APPROVER_ROLES)], async (req, res) => {
  try {
    const status = req.query.status;
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const where = [];
    const args = [];
    if (status) { where.push('status = ?'); args.push(status); }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const totalRow = await db.prepare(`SELECT COUNT(*)::int AS n FROM approval_requests ${clause}`).get(...args);
    const rows = await db.prepare(
      `SELECT * FROM approval_requests ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
    ).all(...args, limit, offset);
    res.json({ total: totalRow ? totalRow.n : 0, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Execute the underlying action for an approved request (only the safe,
// fully-reconstructible ones). Discount/refund approvals are recorded for audit
// but not auto-executed — the requester re-submits once approved.
async function executeApproved(reqRow) {
  if (reqRow.type === 'delete' && reqRow.resource === 'batches' && reqRow.resource_id) {
    const id = reqRow.resource_id;
    await db.prepare('DELETE FROM attendance WHERE session_id IN (SELECT id FROM sessions WHERE batch_id=?)').run(id);
    await db.prepare('DELETE FROM attendance WHERE batch_id=?').run(id);
    await db.prepare('DELETE FROM submissions WHERE assessment_id IN (SELECT id FROM assessments WHERE batch_id=?)').run(id);
    await db.prepare('DELETE FROM assessments WHERE batch_id=?').run(id);
    await db.prepare('DELETE FROM certificates WHERE batch_id=?').run(id);
    await db.prepare('DELETE FROM sessions WHERE batch_id=?').run(id);
    try { await db.prepare('DELETE FROM batch_module_trainers WHERE batch_id=?').run(id); } catch (e) {}
    await db.prepare('UPDATE students SET batch_id=NULL WHERE batch_id=?').run(id);
    await db.prepare('DELETE FROM batches WHERE id=?').run(id);
    return true;
  }
  return false; // nothing to auto-run
}

// POST /api/approvals/:id/decision  { decision: 'approve'|'reject', reason }
router.post('/:id/decision', [authenticate, requireRole(...APPROVER_ROLES)], async (req, res) => {
  try {
    const { decision, reason } = req.body;
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision must be approve or reject' });
    const row = await db.prepare('SELECT * FROM approval_requests WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Request not found' });
    if (row.status !== 'pending') return res.status(400).json({ error: 'Request already ' + row.status });
    // A requester cannot approve their own request (that defeats maker-checker).
    if (decision === 'approve' && row.requested_by && Number(row.requested_by) === Number(req.user.id)) {
      return res.status(403).json({ error: 'You cannot approve your own request' });
    }

    const status = decision === 'approve' ? 'approved' : 'rejected';
    let executed = false;
    if (decision === 'approve') {
      try { executed = await executeApproved(row); } catch (e) { return res.status(500).json({ error: 'Approved but action failed: ' + e.message }); }
    }
    await db.prepare(`UPDATE approval_requests SET status=?, decided_by=?, decided_by_email=?,
      decided_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'), reason=? WHERE id=?`)
      .run(status, req.user.id, req.user.email || null, reason || null, row.id);
    invalidate();
    res.json({ message: 'Request ' + status, executed });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

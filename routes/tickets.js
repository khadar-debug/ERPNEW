const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const { db } = require('../database');
const { authenticate } = require('../middleware/auth');
const { requirePerm, can } = require('../middleware/perm');
const { centerScopeIds, assignedCenterIds } = require('../middleware/center-scope');
const { startRole, nextRole, levelOf, computeDueAt, ladderFor, loadLadders } = require('../middleware/ticket-ladder');
const s3 = require('../lib/s3');

router.use(authenticate);

// Attachments: keep files in memory just long enough to hand off to S3.
// 15 MB per file, up to 5 files per request.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 5 } });

// Persist one uploaded file to S3 and return { file_url, file_key }. Storage is
// S3-only (same bucket the rest of the app uses); if S3 isn't configured this
// throws so the caller surfaces a clear error rather than silently writing to disk.
async function storeFile(file) {
  const safe = (file.originalname || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
  const key = `tickets/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`;
  const url = await s3.uploadBuffer(key, file.buffer, file.mimetype);
  return { file_url: url, file_key: key };
}

const PRIORITIES = ['hot', 'warm', 'cold'];
const OPEN_STATES = ['open', 'in_progress', 'reopened'];

function nowStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ── Auto-escalation sweep ────────────────────────────────────────────────────
// Runs lazily whenever tickets are listed/opened. Any open ticket whose current
// rung has passed its due_at without a response climbs to the next rung on the
// raiser's ladder, with a fresh SLA clock. Tickets already at the top rung
// (nextRole === null) simply stay put — there is nowhere higher to go.
async function runEscalationSweep() {
  let overdue;
  try {
    overdue = await db.prepare(
      `SELECT * FROM tickets
       WHERE status IN ('open','in_progress','reopened')
         AND due_at IS NOT NULL
         AND due_at < to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`
    ).all();
  } catch (e) { return; }

  await loadLadders(); // ensure the ladder cache reflects any CEO edits

  for (const t of overdue) {
    let curRole = t.assigned_role;
    let curLevel = t.level || 1;
    let hopped = false;
    // A single sweep may need to jump several rungs if the ticket has been
    // ignored for a long time. Recompute the due date after each hop and keep
    // climbing while it remains overdue.
    let guard = 0;
    while (guard++ < ladderFor(t.raised_by_role).length + 1) {
      const to = nextRole(t.raised_by_role, curRole);
      if (!to) break;                                  // already at the top rung
      const toLevel = levelOf(t.raised_by_role, to);
      try {
        await db.prepare(
          `INSERT INTO ticket_escalations (ticket_id, from_role, to_role, from_level, to_level, reason)
           VALUES (?,?,?,?,?,?)`
        ).run(t.id, curRole, to, curLevel, toLevel, 'SLA breach — auto-escalated');
      } catch (e) { /* audit best-effort */ }
      curRole = to; curLevel = toLevel; hopped = true;
      const due = await computeDueAt(t.raised_by_role, t.priority);
      // Stop if this new rung is not yet overdue, or has no SLA (never escalates).
      if (!due || due >= nowStr()) {
        await db.prepare(
          `UPDATE tickets SET assigned_role=?, level=?, due_at=?, status='open',
             updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
        ).run(curRole, curLevel, due, t.id);
        hopped = false; // already persisted
        break;
      }
    }
    if (hopped) {
      // Reached the top rung while still overdue: park it there with no clock.
      await db.prepare(
        `UPDATE tickets SET assigned_role=?, level=?, due_at=NULL, status='open',
           updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
      ).run(curRole, curLevel, t.id);
    }
  }
}

// Build the visibility WHERE clause for the current user.
//   admin              → everything
//   otherwise          → tickets they raised OR tickets currently assigned to
//                        their role (narrowed to their center scope, if any).
async function visibilityClause(user) {
  if (user.role === 'admin') return { sql: '', params: [] };
  const parts = ['raised_by = ?'];
  const params = [user.id];

  const scoped = await centerScopeIds(user);         // null = no center restriction
  if (scoped && scoped.length) {
    const ph = scoped.map(() => '?').join(',');
    parts.push(`(assigned_role = ? AND (center_id IS NULL OR center_id IN (${ph})))`);
    params.push(user.role, ...scoped);
  } else {
    parts.push('assigned_role = ?');
    params.push(user.role);
  }
  return { sql: '(' + parts.join(' OR ') + ')', params };
}

// ── List tickets ─────────────────────────────────────────────────────────────
// GET /api/tickets?status=&priority=&mine=1&limit=&offset=
router.get('/', requirePerm('view_tickets'), async (req, res) => {
  try {
    await runEscalationSweep();

    const limit = Math.min(parseInt(req.query.limit) || 100, 500);
    const offset = parseInt(req.query.offset) || 0;

    const where = [];
    const params = [];

    const vis = await visibilityClause(req.user);
    if (vis.sql) { where.push(vis.sql); params.push(...vis.params); }

    if (req.query.mine === '1') { where.push('raised_by = ?'); params.push(req.user.id); }
    if (req.query.status)   { where.push('status = ?');   params.push(req.query.status); }
    if (req.query.priority) { where.push('priority = ?'); params.push(req.query.priority); }

    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const rows = await db.prepare(
      `SELECT * FROM tickets ${clause}
       ORDER BY (status IN ('open','in_progress','reopened')) DESC,
                CASE priority WHEN 'hot' THEN 0 WHEN 'warm' THEN 1 ELSE 2 END,
                created_at DESC
       LIMIT ? OFFSET ?`
    ).all(...params, limit, offset);
    const total = (await db.prepare(`SELECT COUNT(*) AS c FROM tickets ${clause}`).get(...params)).c;
    res.json({ total, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Ticket detail (+ followups + escalation history) ─────────────────────────
router.get('/:id', requirePerm('view_tickets'), async (req, res) => {
  try {
    await runEscalationSweep();
    const t = await db.prepare('SELECT * FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await canSeeTicket(req.user, t))) return res.status(403).json({ error: 'Not allowed to view this ticket' });

    const followups = await db.prepare('SELECT * FROM ticket_followups WHERE ticket_id=? ORDER BY created_at ASC').all(t.id);
    const escalations = await db.prepare('SELECT * FROM ticket_escalations WHERE ticket_id=? ORDER BY created_at ASC').all(t.id);
    let attachments = [];
    try { attachments = await db.prepare('SELECT * FROM ticket_attachments WHERE ticket_id=? ORDER BY created_at ASC').all(t.id); } catch (e) {}
    res.json({ ticket: t, followups, escalations, attachments, ladder: ladderFor(t.raised_by_role) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Can this user see this specific ticket? Raiser, admin, or the currently
// assigned role (within center scope) — mirrors visibilityClause.
async function canSeeTicket(user, t) {
  if (user.role === 'admin') return true;
  if (t.raised_by === user.id) return true;
  if (t.assigned_role === user.role) {
    const scoped = await centerScopeIds(user);
    if (!scoped || !scoped.length) return true;
    return t.center_id == null || scoped.map(Number).includes(Number(t.center_id));
  }
  return false;
}

// ── Raise a ticket ────────────────────────────────────────────────────────────
router.post('/', requirePerm('create_tickets'), async (req, res) => {
  try {
    const subject = (req.body.subject || '').trim();
    if (!subject) return res.status(400).json({ error: 'Subject is required' });
    const description = (req.body.description || '').trim();
    let priority = (req.body.priority || 'warm').toLowerCase();
    if (!PRIORITIES.includes(priority)) priority = 'warm';

    // Center: explicit body value, else the raiser's first assigned center.
    let centerId = req.body.center_id ? Number(req.body.center_id) : null;
    if (!centerId) {
      try { const ids = await assignedCenterIds(req.user); if (ids && ids.length) centerId = ids[0]; } catch (e) {}
    }

    await loadLadders(); // reflect any CEO ladder edits before assigning the first rung
    const assignedRole = startRole(req.user.role);
    const dueAt = await computeDueAt(req.user.role, priority);

    const row = await db.prepare(
      `INSERT INTO tickets
        (subject, description, priority, status, raised_by, raised_by_email, raised_by_role,
         center_id, assigned_role, level, due_at)
       VALUES (?,?,?, 'open', ?,?,?, ?,?, 1, ?)
       RETURNING id`
    ).get(subject, description, priority, req.user.id, req.user.email, req.user.role, centerId, assignedRole, dueAt);

    res.status(201).json({ id: row.id, assigned_role: assignedRole, due_at: dueAt });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Add a followup / reply ────────────────────────────────────────────────────
// A reply by anyone other than the raiser counts as a response: it stops the
// SLA clock for the current rung (due_at → NULL) and moves an 'open' ticket to
// 'in_progress'. The raiser replying is just a comment and does not stop escalation.
router.post('/:id/followups', requirePerm('view_tickets'), async (req, res) => {
  try {
    const t = await db.prepare('SELECT * FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await canSeeTicket(req.user, t))) return res.status(403).json({ error: 'Not allowed' });
    const body = (req.body.body || '').trim();
    if (!body) return res.status(400).json({ error: 'Message body is required' });

    const isResponse = req.user.id !== t.raised_by;
    await db.prepare(
      `INSERT INTO ticket_followups (ticket_id, author_id, author_email, author_role, body, is_response)
       VALUES (?,?,?,?,?,?)`
    ).run(t.id, req.user.id, req.user.email, req.user.role, body, isResponse);

    if (isResponse && OPEN_STATES.includes(t.status)) {
      await db.prepare(
        `UPDATE tickets SET status = CASE WHEN status='open' THEN 'in_progress' ELSE status END,
           last_response_at = to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
           due_at = NULL,
           updated_at = to_char(now(),'YYYY-MM-DD HH24:MI:SS')
         WHERE id=?`
      ).run(t.id);
    }
    res.status(201).json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Attach files/images to a ticket ───────────────────────────────────────────
// Anyone who can see the ticket may attach. Accepts one or more files under the
// field name "files". Optional body.followup_id ties them to a specific reply.
router.post('/:id/attachments', requirePerm('view_tickets'), upload.array('files', 5), async (req, res) => {
  try {
    const t = await db.prepare('SELECT * FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await canSeeTicket(req.user, t))) return res.status(403).json({ error: 'Not allowed' });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
    const followupId = req.body.followup_id ? Number(req.body.followup_id) : null;

    const saved = [];
    for (const f of files) {
      let stored;
      try { stored = await storeFile(f); }
      catch (e) { return res.status(500).json({ error: 'File storage failed: ' + e.message }); }
      const row = await db.prepare(
        `INSERT INTO ticket_attachments
          (ticket_id, followup_id, file_name, file_url, file_key, content_type, size_bytes, uploaded_by, uploaded_by_email)
         VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`
      ).get(t.id, followupId, f.originalname, stored.file_url, stored.file_key, f.mimetype, f.size, req.user.id, req.user.email);
      saved.push({ id: row.id, file_name: f.originalname, file_url: stored.file_url, content_type: f.mimetype });
    }
    res.status(201).json({ attachments: saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Status transitions: resolve / close / reopen ──────────────────────────────
router.post('/:id/status', requirePerm('view_tickets'), async (req, res) => {
  try {
    const t = await db.prepare('SELECT * FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await canSeeTicket(req.user, t))) return res.status(403).json({ error: 'Not allowed' });

    const action = (req.body.action || '').toLowerCase();
    const isRaiser = req.user.id === t.raised_by;
    const isResponder = req.user.role === 'admin' || t.assigned_role === req.user.role;

    if (action === 'resolve') {
      if (!isResponder) return res.status(403).json({ error: 'Only the assigned team can resolve a ticket' });
      await db.prepare(
        `UPDATE tickets SET status='resolved', resolved_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
           due_at=NULL, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
      ).run(t.id);
    } else if (action === 'close') {
      if (!isRaiser && !isResponder) return res.status(403).json({ error: 'Not allowed to close this ticket' });
      await db.prepare(
        `UPDATE tickets SET status='closed', closed_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
           due_at=NULL, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
      ).run(t.id);
    } else if (action === 'reopen') {
      if (!isRaiser && !isResponder) return res.status(403).json({ error: 'Not allowed to reopen this ticket' });
      // Restart the clock at the CURRENT rung from now.
      const due = await computeDueAt(t.raised_by_role, t.priority);
      await db.prepare(
        `UPDATE tickets SET status='reopened', resolved_at=NULL, closed_at=NULL, due_at=?,
           updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
      ).run(due, t.id);
    } else {
      return res.status(400).json({ error: 'Unknown action (expected resolve|close|reopen)' });
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Manual escalate (assigned responder or admin can bump it up now) ──────────
router.post('/:id/escalate', requirePerm('view_tickets'), async (req, res) => {
  try {
    const t = await db.prepare('SELECT * FROM tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    const isResponder = req.user.role === 'admin' || t.assigned_role === req.user.role;
    if (!isResponder) return res.status(403).json({ error: 'Only the assigned team can escalate' });
    if (!OPEN_STATES.includes(t.status)) return res.status(400).json({ error: 'Only an open ticket can be escalated' });

    await loadLadders(); // reflect any CEO ladder edits before computing the next rung
    const to = nextRole(t.raised_by_role, t.assigned_role);
    if (!to) return res.status(400).json({ error: 'Ticket is already at the top of the ladder' });
    const toLevel = levelOf(t.raised_by_role, to);
    const due = await computeDueAt(t.raised_by_role, t.priority);

    await db.prepare(
      `INSERT INTO ticket_escalations (ticket_id, from_role, to_role, from_level, to_level, reason)
       VALUES (?,?,?,?,?,?)`
    ).run(t.id, t.assigned_role, to, t.level, toLevel, (req.body.reason || 'Manually escalated'));
    await db.prepare(
      `UPDATE tickets SET assigned_role=?, level=?, due_at=?, status='open',
         updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`
    ).run(to, toLevel, due, t.id);
    res.json({ ok: true, assigned_role: to, level: toLevel });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

// Admin "Sent Mails" — a single, searchable view of every email the application
// has dispatched. The primary source is the central `sent_emails` table (written
// by notifications.sendEmail() on every send). For history that predates central
// logging we also fold in the two pre-existing per-feature logs:
//   • external_ticket_emails — replies/acknowledgements to external tickets
//   • email_tracking         — lead / campaign emails (with open & click counts)
// so the page is not empty on day one. Admin-only.

const express = require('express');
const router = express.Router();
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');

router.use(authenticate, requireRole('admin'));

// Normalised UNION of all three sources. created_at is stored as TEXT in
// 'YYYY-MM-DD HH24:MI:SS' form everywhere, so lexical comparison == chronological.
const UNION_SQL = `
  SELECT 'app' AS source, ('a' || id::text) AS uid, to_email, cc, subject, body,
         status, message_id, module, created_at,
         0 AS opens, 0 AS clicks
    FROM sent_emails
  UNION ALL
  SELECT 'ticket' AS source, ('t' || id::text) AS uid, to_email, NULL AS cc, subject, body,
         'sent' AS status, NULL AS message_id,
         COALESCE(NULLIF(sent_by_email, ''), 'external-ticket') AS module, created_at,
         0 AS opens, 0 AS clicks
    FROM external_ticket_emails
  UNION ALL
  SELECT 'lead' AS source, ('l' || et.id::text) AS uid, l.email AS to_email, NULL AS cc,
         et.subject, et.body, 'sent' AS status, et.uuid AS message_id,
         'lead-campaign' AS module, et.sent_at AS created_at,
         COALESCE(et.open_count, 0) AS opens, COALESCE(et.click_count, 0) AS clicks
    FROM email_tracking et
    LEFT JOIN leads l ON l.id = et.lead_id
`;

// GET /api/sent-emails — list with filters + pagination.
// Query params: q (recipient/subject), status, source, from (YYYY-MM-DD),
// to (YYYY-MM-DD), page (1-based), limit.
router.get('/', async (req, res) => {
  try {
    const q      = (req.query.q || '').trim();
    const status = (req.query.status || '').trim();
    const source = (req.query.source || '').trim();
    const from   = (req.query.from || '').trim();
    const to     = (req.query.to || '').trim();
    const page   = Math.max(1, parseInt(req.query.page) || 1);
    const limit  = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    // NOTE: the db adapter translates `?` placeholders to $1..$N in order, so use
    // `?` everywhere and keep the args array in the exact same left-to-right order.
    const where = [];
    const args  = [];
    if (q)      { const like = '%' + q + '%'; where.push('(to_email ILIKE ? OR subject ILIKE ?)'); args.push(like, like); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (source) { where.push('source = ?'); args.push(source); }
    if (from)   { where.push('created_at >= ?'); args.push(from + ' 00:00:00'); }
    if (to)     { where.push('created_at <= ?'); args.push(to + ' 23:59:59'); }
    const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';

    const countRow = await db.prepare(
      `SELECT COUNT(*) AS cnt FROM (${UNION_SQL}) u ${whereSql}`
    ).get(...args);
    const total = parseInt(countRow ? countRow.cnt : 0) || 0;

    const rows = await db.prepare(
      `SELECT * FROM (${UNION_SQL}) u ${whereSql}
       ORDER BY created_at DESC NULLS LAST
       LIMIT ? OFFSET ?`
    ).all(...args, limit, offset);

    res.json({
      rows: rows || [],
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/sent-emails/stats — small summary for the header cards.
router.get('/stats', async (req, res) => {
  try {
    const row = await db.prepare(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE status = 'failed') AS failed,
         COUNT(*) FILTER (WHERE substr(created_at,1,10) = to_char(now(),'YYYY-MM-DD')) AS today
       FROM (${UNION_SQL}) u`
    ).get();
    res.json({
      total:  parseInt(row && row.total)  || 0,
      failed: parseInt(row && row.failed) || 0,
      today:  parseInt(row && row.today)  || 0,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;

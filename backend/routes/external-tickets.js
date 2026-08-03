const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const { db } = require('../database');
const { authenticate } = require('../middleware/auth');
const { requireRole } = require('../middleware/auth');
const s3 = require('../lib/s3');
const { sendEmail, renderTemplate } = require('../notifications');

// Attachments: memory storage, handed straight to S3. 15 MB/file, up to 5 files.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 5 } });

async function storeFile(file) {
  const safe = (file.originalname || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
  const key = `external-tickets/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`;
  const url = await s3.uploadBuffer(key, file.buffer, file.mimetype);
  return { file_url: url, file_key: key };
}

// Read an optional app_settings override (so the acknowledgement text can later be
// tuned from the DB without a code change); returns fallback when unset/absent.
async function getSetting(key, fallback) {
  try {
    const row = await db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
    if (row && row.value != null && String(row.value).trim() !== '') return row.value;
  } catch (e) {}
  return fallback;
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Auto-acknowledgement ──────────────────────────────────────────────────────
// The instant a ticket is logged, email the submitter a branded "we've received
// your request" note. Enabled by default; can be turned off by setting the
// app_settings key EXT_TICKET_ACK_ENABLED to '0'. Subject/opening line are also
// overridable via EXT_TICKET_ACK_SUBJECT / EXT_TICKET_ACK_MESSAGE. Returns true
// only when the mail was actually accepted by the transport.
async function sendAcknowledgement(t) {
  if (!t.email) return false;
  if ((await getSetting('EXT_TICKET_ACK_ENABLED', '1')) === '0') return false;

  const subject = (await getSetting('EXT_TICKET_ACK_SUBJECT',
    "We've received your request — Rooman Support (Ticket #{{id}})"))
    .replace(/\{\{\s*id\s*\}\}/g, t.id);
  const message = await getSetting('EXT_TICKET_ACK_MESSAGE',
    'Thank you for reaching out to us. Our team will connect with you shortly.');

  const html =
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;color:#1f2937">' +
      '<div style="background:#1e2a5a;padding:18px 24px;border-radius:8px 8px 0 0">' +
        '<h2 style="color:#fff;margin:0;font-size:18px;letter-spacing:.5px">Rooman — Hire AI Support</h2>' +
      '</div>' +
      '<div style="border:1px solid #e5e7eb;border-top:none;padding:24px;border-radius:0 0 8px 8px">' +
        '<p style="margin:0 0 14px">Dear ' + escHtml(t.name || 'Sir/Madam') + ',</p>' +
        '<p style="margin:0 0 14px">' + escHtml(message) + '</p>' +
        '<p style="margin:0 0 8px">We have logged your request from <b>Hire AI</b> with the reference below:</p>' +
        '<table style="font-size:14px;margin:0 0 16px;border-collapse:collapse">' +
          '<tr><td style="color:#6b7280;padding:2px 14px 2px 0">Ticket No</td><td style="font-weight:600">#' + escHtml(t.id) + '</td></tr>' +
          '<tr><td style="color:#6b7280;padding:2px 14px 2px 0">Subject</td><td style="font-weight:600">' + escHtml(t.title || '') + '</td></tr>' +
          '<tr><td style="color:#6b7280;padding:2px 14px 2px 0">Received via</td><td style="font-weight:600">Hire AI</td></tr>' +
        '</table>' +
        '<p style="margin:0 0 14px;color:#6b7280;font-size:13px">This is an automated acknowledgement — there is no need to reply to this email. Our team will follow up with you directly.</p>' +
        '<p style="margin:0;color:#374151">Warm regards,<br>Team Rooman</p>' +
      '</div>' +
    '</div>';

  const cc = await getSetting('EXT_TICKET_ACK_CC', 'learn@rooman.com');
  const info = await sendEmail(t.email, subject, html, null, cc ? { cc } : undefined);
  if (!info || info.skipped || info.error) return false;

  // Record it in the ticket's email history (sent_by null = system/auto).
  try {
    await db.prepare(
      `INSERT INTO external_ticket_emails (external_ticket_id, to_email, subject, body, sent_by, sent_by_email)
       VALUES (?,?,?,?,?,?)`
    ).run(t.id, t.email, subject, html, null, 'auto-acknowledgement');
    await db.prepare("UPDATE external_tickets SET last_emailed_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(t.id);
  } catch (e) { /* logging failure must not affect the submission */ }
  return true;
}

// ── API key management ───────────────────────────────────────────────────────
// The key lives in app_settings under EXTERNAL_TICKET_API_KEY. It is generated on
// first read if missing, so the feature works out of the box.
const API_KEY_SETTING = 'EXTERNAL_TICKET_API_KEY';

async function getApiKey() {
  let row;
  try { row = await db.prepare('SELECT value FROM app_settings WHERE key=?').get(API_KEY_SETTING); } catch (e) {}
  if (row && row.value) return row.value;
  const key = 'ext_' + crypto.randomBytes(24).toString('hex');
  await db.prepare(
    "INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')"
  ).run(API_KEY_SETTING, key);
  return key;
}

// Constant-time comparison so a wrong key can't be guessed by timing.
function keysMatch(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (e) { return false; }
}

// ── PUBLIC: submit an external ticket ─────────────────────────────────────────
// POST /api/external-tickets/submit   (NO session — API key required)
// Accepts JSON or multipart/form-data. Fields: name, email, number|phone,
// title, description, source(optional). Files under the "attachments" field.
// Header: X-API-Key: <key>   (also accepts ?api_key= or body.api_key)
router.post('/submit', upload.array('attachments', 5), async (req, res) => {
  try {
    const provided = req.get('x-api-key') || req.query.api_key || (req.body && req.body.api_key);
    const key = await getApiKey();
    if (!keysMatch(provided, key)) return res.status(401).json({ error: 'Invalid or missing API key' });

    const b = req.body || {};
    const name = (b.name || '').toString().trim();
    const email = (b.email || '').toString().trim();
    const phone = (b.number || b.phone || '').toString().trim();
    const title = (b.title || '').toString().trim();
    const description = (b.description || '').toString().trim();
    const source = (b.source || '').toString().trim();

    if (!title) return res.status(400).json({ error: 'title is required' });
    if (!email && !phone) return res.status(400).json({ error: 'Provide at least an email or a number' });
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Invalid email' });

    const row = await db.prepare(
      `INSERT INTO external_tickets (name, email, phone, title, description, source, status)
       VALUES (?,?,?,?,?,?, 'open') RETURNING id`
    ).get(name || null, email || null, phone || null, title, description || null, source || null);
    const ticketId = row.id;

    const files = req.files || [];
    const saved = [];
    for (const f of files) {
      let stored;
      try { stored = await storeFile(f); }
      catch (e) { /* skip this file but keep the ticket; report in response */ continue; }
      await db.prepare(
        `INSERT INTO external_ticket_attachments (external_ticket_id, file_name, file_url, file_key, content_type, size_bytes)
         VALUES (?,?,?,?,?,?)`
      ).run(ticketId, f.originalname, stored.file_url, stored.file_key, f.mimetype, f.size);
      saved.push({ file_name: f.originalname, file_url: stored.file_url });
    }

    // Auto-acknowledgement to the requester (non-blocking; never fails the ticket).
    let acknowledged = false;
    if (email) {
      try { acknowledged = await sendAcknowledgement({ id: ticketId, name, email, title }); }
      catch (e) { /* acknowledgement is best-effort */ }
    }

    res.status(201).json({ ok: true, id: ticketId, attachments_saved: saved.length, acknowledged });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Everything below is admin-only and needs a session.
router.use(authenticate, requireRole('admin'));

// ── ADMIN: integration config (endpoint URL + API key) ────────────────────────
router.get('/config', async (req, res) => {
  try {
    const key = await getApiKey();
    const base = (req.protocol + '://' + req.get('host')).replace(/\/$/, '');
    res.json({ api_key: key, submit_url: base + '/api/external-tickets/submit', s3_ready: s3.isConfigured() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Regenerate the API key (invalidates the old one).
router.post('/config/regenerate', async (req, res) => {
  try {
    const key = 'ext_' + crypto.randomBytes(24).toString('hex');
    await db.prepare(
      "INSERT INTO app_settings (key,value,updated_at) VALUES (?,?,to_char(now(),'YYYY-MM-DD HH24:MI:SS')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS')"
    ).run(API_KEY_SETTING, key);
    res.json({ api_key: key });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ADMIN: list external tickets (+ attachment counts) ────────────────────────
router.get('/', async (req, res) => {
  try {
    const status = (req.query.status || '').trim();
    const where = status ? 'WHERE status=?' : '';
    const params = status ? [status] : [];
    const rows = await db.prepare(
      `SELECT et.*,
              (SELECT COUNT(*) FROM external_ticket_attachments a WHERE a.external_ticket_id=et.id) AS attachment_count,
              (SELECT COUNT(*) FROM external_ticket_emails e WHERE e.external_ticket_id=et.id) AS email_count
       FROM external_tickets et ${where}
       ORDER BY (status='open') DESC, created_at DESC`
    ).all(...params);
    res.json({ rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ADMIN: view/download an attachment (proxied through the server) ───────────
// The S3 bucket is private, so linking straight to the object URL returns an
// AccessDenied XML page. Instead we stream the bytes back through this
// authenticated route. Opened via window.open, which can't set an Authorization
// header, so the token is accepted as ?token= (see middleware/auth.js).
router.get('/attachment/:attId', async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM external_ticket_attachments WHERE id=?').get(req.params.attId);
    if (!a) return res.status(404).json({ error: 'Attachment not found' });
    if (!a.file_key) return res.status(404).json({ error: 'Attachment has no stored file' });
    const obj = await s3.getObject(a.file_key);
    res.setHeader('Content-Type', a.content_type || obj.contentType || 'application/octet-stream');
    if (obj.contentLength != null) res.setHeader('Content-Length', obj.contentLength);
    // inline so images/PDFs preview in the browser; filename kept for downloads
    const safeName = (a.file_name || 'file').replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Disposition', 'inline; filename="' + safeName + '"');
    obj.body.pipe(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ADMIN: one external ticket (+ attachments + email history) ────────────────
router.get('/:id', async (req, res) => {
  try {
    const t = await db.prepare('SELECT * FROM external_tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    const attachments = await db.prepare('SELECT * FROM external_ticket_attachments WHERE external_ticket_id=? ORDER BY id').all(t.id);
    const emails = await db.prepare('SELECT * FROM external_ticket_emails WHERE external_ticket_id=? ORDER BY created_at DESC').all(t.id);
    res.json({ ticket: t, attachments, emails });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ADMIN: update status (open / in_progress / resolved / closed) ─────────────
router.post('/:id/status', async (req, res) => {
  try {
    const status = (req.body.status || '').trim();
    if (!['open', 'in_progress', 'resolved', 'closed'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const t = await db.prepare('SELECT id FROM external_tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    await db.prepare('UPDATE external_tickets SET status=? WHERE id=?').run(status, t.id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── ADMIN: email the submitter (free-form or via a template) ──────────────────
// Body: { subject, body }  (the frontend fills these from a template or free text)
router.post('/:id/email', async (req, res) => {
  try {
    const t = await db.prepare('SELECT * FROM external_tickets WHERE id=?').get(req.params.id);
    if (!t) return res.status(404).json({ error: 'Ticket not found' });
    if (!t.email) return res.status(400).json({ error: 'This ticket has no email address to reply to' });

    // Fill in template placeholders like {{lead_name}} / {{name}} with this
    // ticket's details (same {{var}} syntax the app's Email Templates use).
    // Several aliases point at the same field so common templates just work.
    const vars = {
      lead_name: t.name || '', name: t.name || '', full_name: t.name || '',
      email: t.email || '', phone: t.phone || '', number: t.phone || '',
      title: t.title || '', subject: t.title || '',
      description: t.description || '', message: t.description || '',
      source: t.source || '', id: t.id, ticket_id: t.id,
    };
    const subject = renderTemplate((req.body.subject || '').trim(), vars);
    const body = renderTemplate((req.body.body || '').trim(), vars);
    if (!subject) return res.status(400).json({ error: 'Subject is required' });
    if (!body) return res.status(400).json({ error: 'Message body is required' });

    // Body may be HTML (from a template) or plain text (free-form). If it has no
    // tags, wrap newlines so it renders as typed.
    const html = /<[a-z][\s\S]*>/i.test(body) ? body : body.replace(/\n/g, '<br>');

    try {
      await sendEmail(t.email, subject, html);
    } catch (e) {
      return res.status(502).json({ error: 'Email could not be sent: ' + e.message });
    }

    await db.prepare(
      `INSERT INTO external_ticket_emails (external_ticket_id, to_email, subject, body, sent_by, sent_by_email)
       VALUES (?,?,?,?,?,?)`
    ).run(t.id, t.email, subject, body, req.user.id, req.user.email);
    await db.prepare("UPDATE external_tickets SET last_emailed_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(t.id);

    res.json({ ok: true, to: t.email });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

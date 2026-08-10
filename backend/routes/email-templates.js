const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { nowIST } = require('../lib/ist');

let multer;
try { multer = require('multer'); } catch (e) { /* optional */ }

// Attachments live under public/ so they are served statically at /uploads/email-attachments/<file>.
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads', 'public', 'email-attachments');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) { /* ignore */ }

const upload = multer ? multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const safe = String(file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
      cb(null, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '-' + safe);
    }
  }),
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB per file
}) : null;

function parseAttachments(s) { try { return s ? JSON.parse(s) : []; } catch (e) { return []; } }
function cleanAttachments(a) {
  if (!Array.isArray(a)) return [];
  return a.filter(x => x && x.url).map(x => ({ name: String(x.name || 'file'), url: String(x.url), size: Number(x.size) || 0 }));
}

// Everything here requires a logged-in user; writes additionally require admin.
router.use(authenticate);

// List all templates
router.get('/', async (req, res) => {
  try {
    const rows = await db.prepare('SELECT * FROM email_templates ORDER BY is_default DESC, name').all();
    res.json(rows.map(r => ({ ...r, attachments: parseAttachments(r.attachments) })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Get one template
router.get('/:id', async (req, res) => {
  try {
    const r = await db.prepare('SELECT * FROM email_templates WHERE id=?').get(req.params.id);
    if (!r) return res.status(404).json({ error: 'Template not found' });
    res.json({ ...r, attachments: parseAttachments(r.attachments) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Upload a single attachment file (admin). Returns metadata the client stores with the template.
router.post('/upload', requireRole('admin'), (req, res) => {
  if (!upload) return res.status(503).json({ error: 'File upload unavailable (multer not installed)' });
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    res.json({
      name: req.file.originalname,
      url: '/uploads/email-attachments/' + req.file.filename,
      size: req.file.size
    });
  });
});

// Create a template (admin)
router.post('/', requireRole('admin'), async (req, res) => {
  try {
    const { name, category, subject, body, is_default, is_active, attachments } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Template name is required' });
    if (!body || !String(body).trim()) return res.status(400).json({ error: 'Message body is required' });
    const now = nowIST();
    const def = is_default ? 1 : 0;
    const r = await db.prepare('INSERT INTO email_templates (name,category,subject,body,is_default,is_active,attachments,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(String(name).trim(), category || null, subject || null, body, def, is_active === false ? 0 : 1, JSON.stringify(cleanAttachments(attachments)), req.user.id, now, now);
    if (def) await db.prepare('UPDATE email_templates SET is_default=0 WHERE id!=?').run(r.lastInsertRowid);
    res.status(201).json({ id: r.lastInsertRowid, message: 'Template created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Update a template (admin)
router.put('/:id', requireRole('admin'), async (req, res) => {
  try {
    const { name, category, subject, body, is_default, is_active, attachments } = req.body;
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Template name is required' });
    if (!body || !String(body).trim()) return res.status(400).json({ error: 'Message body is required' });
    const now = nowIST();
    const def = is_default ? 1 : 0;
    const r = await db.prepare('UPDATE email_templates SET name=?,category=?,subject=?,body=?,is_default=?,is_active=?,attachments=?,updated_at=? WHERE id=?')
      .run(String(name).trim(), category || null, subject || null, body, def, is_active === false ? 0 : 1, JSON.stringify(cleanAttachments(attachments)), now, req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Template not found' });
    if (def) await db.prepare('UPDATE email_templates SET is_default=0 WHERE id!=?').run(req.params.id);
    res.json({ message: 'Template updated' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Delete a template (admin)
router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    const r = await db.prepare('DELETE FROM email_templates WHERE id=?').run(req.params.id);
    if (r.changes === 0) return res.status(404).json({ error: 'Template not found' });
    res.json({ message: 'Template deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

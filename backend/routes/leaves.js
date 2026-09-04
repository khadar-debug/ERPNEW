const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');
const notify = require('../notifications');
const s3 = require('../lib/s3');
const router = express.Router();
router.use(authenticate);

// Supporting documents: a medical certificate or a letter, so images and PDFs only,
// 3 files of 10MB each. Held in memory just long enough to hand off to S3. Rejecting
// other types here rather than accepting anything keeps the bucket to documents and
// stops someone attaching a video as "proof".
const ALLOWED_DOC_TYPES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];
const MAX_DOCS = 3;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: MAX_DOCS },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_DOC_TYPES.includes(String(file.mimetype).toLowerCase())) return cb(null, true);
    cb(new Error('Only images and PDF files can be attached — ' + (file.originalname || 'that file') + ' is ' + file.mimetype + '.'));
  },
});

// Multer reports "too big" / "too many" / "wrong type" by handing an error to the
// route, which would otherwise surface as an unexplained 500. Wrap it so the
// applicant is told what to do about it instead. Non-multipart requests pass
// straight through, so the JSON callers of POST / are unaffected.
function acceptDocs(req, res, next) {
  upload.array('files', MAX_DOCS)(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Each document must be 10MB or smaller. Photographing the certificate is usually enough — a full-resolution scan is not needed.' });
    if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: 'You can attach at most ' + MAX_DOCS + ' documents to one leave request.' });
    return res.status(400).json({ error: err.message || 'That file could not be accepted.' });
  });
}

async function storeLeaveFile(file) {
  const safe = (file.originalname || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
  const key = `leaves/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`;
  const url = await s3.uploadBuffer(key, file.buffer, file.mimetype);
  return { file_url: url, file_key: key };
}

async function insertLeaveFiles(leaveId, files, userId) {
  const saved = [];
  for (const f of files) {
    const { file_url, file_key } = await storeLeaveFile(f);
    const r = await db.prepare(
      'INSERT INTO leave_attachments (leave_id,file_name,file_url,file_key,content_type,size_bytes,uploaded_by) VALUES (?,?,?,?,?,?,?)'
    ).run(leaveId, f.originalname || 'file', file_url, file_key, f.mimetype, f.size, userId);
    saved.push({ id: r.lastInsertRowid, file_name: f.originalname || 'file', content_type: f.mimetype, size_bytes: f.size });
  }
  return saved;
}

// A leave's documents are visible to the applicant and to anyone who can decide
// leaves. Nobody else — a medical certificate is not general staff reading.
function canSeeLeaveDocs(user, leave) {
  if (!leave) return false;
  if (String(leave.applicant_id) === String(user.id)) return true;
  return user.role !== 'student' && user.role !== 'trainer';
}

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
    // The extra joins feed the leave details popup. approved_by is a user id, so
    // without `ap` the Approved tab could only ever show a bare number; the
    // substitute trainer and the applicant's phone were likewise stored but never
    // readable anywhere in the UI. Every join is a LEFT JOIN so a leave with no
    // decision yet, no substitute, or an applicant who is neither a student nor a
    // trainer still comes back.
    let q = `SELECT l.*, u.name as applicant_name, u.email as applicant_email,
                    ap.name as approver_name,
                    COALESCE(s.phone, t.phone) as applicant_phone,
                    s.parent_phone as applicant_parent_phone,
                    sub.name as substitute_name,
                    subo.name as substitute_online_name,
                    dr.name as documents_requested_by_name,
                    (SELECT count(*) FROM leave_attachments la WHERE la.leave_id=l.id) as attachment_count
             FROM leaves l
             JOIN users u ON l.applicant_id=u.id
             LEFT JOIN users ap ON l.approved_by=ap.id
             LEFT JOIN users dr ON l.documents_requested_by=dr.id
             LEFT JOIN students s ON s.user_id=l.applicant_id
             LEFT JOIN trainers t ON t.user_id=l.applicant_id
             LEFT JOIN trainers subt ON subt.id=l.substitute_trainer_id
             LEFT JOIN users sub ON sub.id=subt.user_id
             LEFT JOIN trainers subot ON subot.id=l.substitute_trainer_id_online
             LEFT JOIN users subo ON subo.id=subot.user_id
             WHERE 1=1`;
    const params = [];
    if (status) { q += ' AND l.status=?'; params.push(status); }
    if (req.user.role === 'student' || req.user.role === 'trainer') { q += ' AND l.applicant_id=?'; params.push(req.user.id); }
    q += ' ORDER BY l.applied_at DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Accepts either JSON (no documents) or multipart/form-data with a `files` field.
// acceptDocs is a no-op on a JSON body, so nothing that posted here before changes.
router.post('/', acceptDocs, async (req, res) => {
  try {
    const { leave_type, start_date, end_date, reason, applicant_type } = req.body;
    const files = req.files || [];

    // A long leave has to come with proof. Checked before the INSERT so a rejected
    // application leaves nothing half-created, and before the S3 upload so we don't
    // pay for bytes we are about to refuse.
    if (leave_type === 'long' && files.length === 0) {
      return res.status(400).json({ error: 'A long leave needs a supporting document — please attach the medical certificate, letter or other proof.' });
    }
    if (files.length && !s3.isConfigured()) {
      return res.status(500).json({ error: 'Document storage is not configured on this server, so the file could not be saved. Please tell the administrator.' });
    }

    const r = await db.prepare('INSERT INTO leaves (applicant_id,applicant_type,leave_type,start_date,end_date,reason) VALUES (?,?,?,?,?,?)').run(req.user.id, applicant_type || req.user.role, leave_type, start_date, end_date, reason);
    const leaveId = r.lastInsertRowid;

    // If S3 refuses the upload the leave itself has already been written. Rather
    // than leave a long leave sitting there with no proof — which is exactly what
    // the rule above forbids — delete it again and report the failure.
    let saved = [];
    if (files.length) {
      try {
        saved = await insertLeaveFiles(leaveId, files, req.user.id);
      } catch (upErr) {
        try { await db.prepare('DELETE FROM leave_attachments WHERE leave_id=?').run(leaveId); } catch (e2) {}
        try { await db.prepare('DELETE FROM leaves WHERE id=?').run(leaveId); } catch (e2) {}
        return res.status(500).json({ error: 'Your leave was not submitted because the document could not be uploaded: ' + upErr.message });
      }
    }

    const contact = await getApplicantContact(req.user.id);
    if (contact.phone) notify.notifyLeaveApplied({ applicantName: contact.name, applicantPhone: contact.phone, leaveType: leave_type, startDate: start_date, endDate: end_date }).catch(() => {});
    res.status(201).json({ id: leaveId, attachments: saved, message: 'Leave applied successfully' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leaves/:id/attachments — list the documents on one leave ────────────
router.get('/:id/attachments', async (req, res) => {
  try {
    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(req.params.id);
    if (!leave) return res.status(404).json({ error: 'Leave request not found' });
    if (!canSeeLeaveDocs(req.user, leave)) return res.status(403).json({ error: 'You do not have access to this leave request' });
    res.json(await db.prepare('SELECT id,leave_id,file_name,content_type,size_bytes,uploaded_by,created_at FROM leave_attachments WHERE leave_id=? ORDER BY created_at ASC').all(req.params.id));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leaves/:id/attachments — attach supporting documents ───────────────
// The applicant may attach to their own request while it is still pending; anyone
// who can decide leaves may attach on their behalf, for proof that arrived by
// WhatsApp or over the counter. Attaching answers an outstanding request, so the
// "documents requested" flag is cleared here.
router.post('/:id/attachments', acceptDocs, async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No file was selected.' });
    if (!s3.isConfigured()) return res.status(500).json({ error: 'Document storage is not configured on this server, so the file could not be saved. Please tell the administrator.' });

    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(req.params.id);
    if (!leave) return res.status(404).json({ error: 'Leave request not found' });

    const isOwner = String(leave.applicant_id) === String(req.user.id);
    const isStaff = req.user.role !== 'student' && req.user.role !== 'trainer';
    if (!isOwner && !isStaff) return res.status(403).json({ error: 'You can only attach documents to your own leave request' });
    // Once a leave has been decided its documents are the record of why. Staff can
    // still file a late certificate against it; the applicant cannot.
    if (isOwner && !isStaff && leave.status !== 'pending') {
      return res.status(400).json({ error: 'This leave has already been ' + leave.status + ', so documents can no longer be added. Please speak to your coordinator.' });
    }

    const existing = await db.prepare('SELECT count(*)::int as c FROM leave_attachments WHERE leave_id=?').get(req.params.id);
    if (Number(existing.c) + files.length > MAX_DOCS) {
      return res.status(400).json({ error: 'This leave already has ' + existing.c + ' document' + (Number(existing.c) === 1 ? '' : 's') + '. At most ' + MAX_DOCS + ' are allowed — remove one first.' });
    }

    const saved = await insertLeaveFiles(req.params.id, files, req.user.id);
    // The request has been answered, so stop nagging the applicant about it.
    if (leave.documents_requested_at) {
      await db.prepare('UPDATE leaves SET documents_requested_at=NULL WHERE id=?').run(req.params.id);
    }
    res.status(201).json({ attachments: saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /leaves/attachments/:fileId — stream one document ────────────────────
// The bucket is private, so the bytes are proxied through here rather than linking
// to S3. Opened via window.open, which cannot set an Authorization header, so the
// token may arrive as ?token= (middleware/auth.js accepts it).
router.get('/attachments/:fileId', async (req, res) => {
  try {
    const f = await db.prepare('SELECT * FROM leave_attachments WHERE id=?').get(req.params.fileId);
    if (!f) return res.status(404).json({ error: 'File not found' });
    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(f.leave_id);
    if (!canSeeLeaveDocs(req.user, leave)) return res.status(403).json({ error: 'You do not have access to this document' });
    if (!f.file_key) return res.status(404).json({ error: 'This attachment has no stored file' });
    const obj = await s3.getObject(f.file_key);
    res.setHeader('Content-Type', f.content_type || obj.contentType || 'application/octet-stream');
    if (obj.contentLength != null) res.setHeader('Content-Length', obj.contentLength);
    const safeName = (f.file_name || 'file').replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Disposition', 'inline; filename="' + safeName + '"');
    obj.body.pipe(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /leaves/attachments/:fileId — remove a document ───────────────────
// Only while the leave is still pending, and never the last document on a long
// leave: that would leave it in the state POST / refuses to create. The S3 object
// is left in place, as elsewhere in the app, so an accidental delete stays
// recoverable from the bucket.
router.delete('/attachments/:fileId', async (req, res) => {
  try {
    const f = await db.prepare('SELECT * FROM leave_attachments WHERE id=?').get(req.params.fileId);
    if (!f) return res.status(404).json({ error: 'File not found' });
    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(f.leave_id);
    if (!leave) return res.status(404).json({ error: 'Leave request not found' });

    const isOwner = String(leave.applicant_id) === String(req.user.id);
    const isStaff = req.user.role !== 'student' && req.user.role !== 'trainer';
    if (!isOwner && !isStaff) return res.status(403).json({ error: 'You can only remove documents from your own leave request' });
    if (leave.status !== 'pending') return res.status(400).json({ error: 'This leave has already been ' + leave.status + ' — its documents are part of the record and cannot be removed.' });

    if (leave.leave_type === 'long') {
      const count = await db.prepare('SELECT count(*)::int as c FROM leave_attachments WHERE leave_id=?').get(f.leave_id);
      if (Number(count.c) <= 1) return res.status(400).json({ error: 'A long leave must keep at least one supporting document. Attach the replacement first, then remove this one.' });
    }

    await db.prepare('DELETE FROM leave_attachments WHERE id=?').run(req.params.fileId);
    res.json({ message: 'Document removed' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /leaves/:id/request-documents — ask the applicant for proof ─────────
// Deliberately does NOT change `status`. The leave stays pending, so it keeps
// showing in the approval queue and the Pending count stays truthful; the applicant
// sees a banner telling them what is needed. Notifying is the whole point of this
// route, so unlike the other leave notifications it is awaited and its outcome
// reported — a request the applicant never hears about is worse than useless.
router.post('/:id/request-documents', requirePerm('approve_leave'), async (req, res) => {
  try {
    const note = String(req.body.note || '').trim();
    if (!note) return res.status(400).json({ error: 'Please say what document is needed — the applicant is shown this message.' });

    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(req.params.id);
    if (!leave) return res.status(404).json({ error: 'Leave request not found' });
    if (leave.status !== 'pending') return res.status(400).json({ error: 'This leave has already been ' + leave.status + ', so there is nothing left to ask for.' });

    await db.prepare("UPDATE leaves SET documents_requested_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'), documents_requested_note=?, documents_requested_by=? WHERE id=?")
      .run(note, req.user.id, req.params.id);

    const contact = await getApplicantContact(leave.applicant_id);
    let notified = false;
    if (contact.phone || contact.email) {
      try {
        await notify.notifyLeaveDocumentsRequested({
          applicantName: contact.name, applicantPhone: contact.phone, applicantEmail: contact.email,
          startDate: leave.start_date, endDate: leave.end_date, note, requestedBy: req.user.name,
        });
        notified = true;
      } catch (e) { console.error('[leaves] document request notification failed:', e.message); }
    }
    res.json({
      message: notified
        ? 'Document requested. The applicant has been told what is needed.'
        : 'Document requested, but we could not reach the applicant — please tell them directly.',
      notified,
    });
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
    // A rejection must carry an explanation (2026-09-04). The old fallback of
    // 'Rejected by coordinator' told the applicant nothing, and it is what every
    // pre-existing rejected row still says because the UI never sent a reason.
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ error: 'Please give a reason for rejecting this leave — the applicant is shown this message.' });
    const leave = await db.prepare('SELECT * FROM leaves WHERE id=?').get(req.params.id);
    if (!leave) return res.status(404).json({ error: 'Leave request not found' });
    if (leave.status !== 'pending') return res.status(400).json({ error: 'This leave has already been ' + leave.status + '.' });
    await db.prepare("UPDATE leaves SET status='rejected', rejection_reason=?, approved_by=?, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(reason, req.user.id, req.params.id);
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

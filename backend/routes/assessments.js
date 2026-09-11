const express = require('express');
const crypto = require('crypto');
const multer = require('multer');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { trainerScope, inClause } = require('../middleware/trainer-scope');
const notify = require('../notifications');
const { monthIST } = require('../lib/ist');
const s3 = require('../lib/s3');
const router = express.Router();
router.use(authenticate);

// ── Assessment attachments ───────────────────────────────────────────────────
// Reference material the trainer/coordinator hands out with an assignment:
// question papers, briefs, images, and recorded walkthroughs. Any file type is
// accepted — the cap is size and count, not extension, because the point of the
// feature is "upload anything the students need".
//
// Files go to S3, not to disk. Production runs from a container that is replaced
// on every deploy, so anything written outside the mounted volume disappears;
// S3 is also where tickets and syllabus reference files already live, so there is
// one place to look for uploaded bytes. The bucket is private, which is why
// downloads are proxied by GET /assessments/files/:fileId instead of linking the
// object URL directly.
const ATTACH_MAX_BYTES = 25 * 1024 * 1024;   // per file
const ATTACH_MAX_FILES = 5;                  // per upload request
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: ATTACH_MAX_BYTES, files: ATTACH_MAX_FILES } });

// multer throws before the handler runs (e.g. a 30MB video), and its default
// error surfaces as an opaque 500. Turn it into a message that says what to do.
function uploadFiles(req, res, next) {
  upload.array('files', ATTACH_MAX_FILES)(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Each file must be under 25MB' });
    if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: 'You can attach at most ' + ATTACH_MAX_FILES + ' files at a time' });
    return res.status(400).json({ error: err.message || 'Upload failed' });
  });
}

// `prefix` keeps the trainer's reference material and the students' handed-in work
// in separate S3 folders, so the bucket can be browsed and audited by eye.
async function storeFile(file, prefix) {
  const safe = (file.originalname || 'file').replace(/[^\w.\-]+/g, '_').slice(-80);
  const key = `${prefix || 'assessments'}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`;
  const url = await s3.uploadBuffer(key, file.buffer, file.mimetype);
  return { file_url: url, file_key: key };
}

// ── Who counts as "in the batch" for an assessment ───────────────────────────
// Everyone ever enrolled, not just the students currently sitting in the room.
// `enrollments` keeps a row per (student, batch) forever — a transfer flips its
// status to 'transferred' rather than deleting it — so it is the record of who
// was ever given this work. A student who left mid-course still owes it, and the
// "not submitted" count has to say so; filtering to active students would quietly
// shrink the denominator and make a batch look more complete than it is.
//
// `students.batch_id` is the safety net, not the source: it is only the student's
// CURRENT primary batch, and it is included so that a student whose enrollment row
// was somehow never written still appears rather than silently vanishing from the
// list of people who owe work.
const ROSTER_SQL = `
  SELECT s.id AS student_id, u.name AS student_name, s.student_code,
         COALESCE(e.status, 'active') AS enrollment_status, e.ended_date
    FROM students s
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN enrollments e ON e.student_id = s.id AND e.batch_id = ?
   WHERE e.id IS NOT NULL OR s.batch_id = ?`;

// The batches a student may see assessments for. Deliberately every batch they
// have ever been enrolled in, to stay consistent with the roster above: if a
// student is counted as still owing an assessment, they must be able to open it
// and hand it in. It also covers students enrolled in more than one batch at once,
// who under the old `students.batch_id` test only ever saw their primary batch.
async function studentBatchIds(userId) {
  const stu = await db.prepare('SELECT id, batch_id FROM students WHERE user_id=?').get(userId);
  if (!stu) return null;
  const rows = await db.prepare('SELECT batch_id FROM enrollments WHERE student_id=?').all(stu.id);
  const ids = rows.map(r => Number(r.batch_id)).filter(Boolean);
  if (stu.batch_id && !ids.includes(Number(stu.batch_id))) ids.push(Number(stu.batch_id));
  return { studentId: Number(stu.id), batchIds: ids };
}

// Returns the students row when this user belongs to that batch, else null.
async function studentOnRoster(userId, batchId) {
  const info = await studentBatchIds(userId);
  if (!info) return null;
  return info.batchIds.includes(Number(batchId)) ? info : null;
}

// True unless the assessment is explicitly a draft. A missing or null `published`
// counts as published on purpose: every assessment that existed before the column
// was added is one students could already see, and a deploy must not make work
// vanish from under a batch part-way through a course.
function isPublished(assessment) {
  return !assessment || assessment.published === undefined || assessment.published === null
    ? true
    : assessment.published === true || assessment.published === 1 || assessment.published === 't';
}

// Accepts what an <input type="time"> sends ('17:00', or '17:00:30' in some
// browsers) and returns a stored 'HH:MM', or null for anything else. Returning null
// rather than throwing means a blank time is simply "no time set", which is the
// normal case for an assignment due "by Friday".
function normalizeTime(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const m = String(v).trim().match(/^([01]?\d|2[0-3]):([0-5]\d)/);
  return m ? String(m[1]).padStart(2, '0') + ':' + m[2] : null;
}

// The deadline as one comparable 'YYYY-MM-DD HH:MM' string, or null if no due date
// was set. A due date with no time means the end of that day, so it is compared at
// 23:59 — otherwise anything handed in during the afternoon of the due date would
// be counted late.
function dueMoment(assessment) {
  if (!assessment || !assessment.due_date) return null;
  const d = String(assessment.due_date).slice(0, 10);
  const t = assessment.due_time ? String(assessment.due_time).slice(0, 5) : '23:59';
  return d + ' ' + t;
}

// Who may DOWNLOAD an assessment's attachments. Deliberately stricter than the
// list endpoints: a direct file link must not become a way for a student in one
// batch to read another batch's question paper.
//   students  — only their own batch
//   trainers  — only batches they teach (same rule the rest of this router uses)
//   staff     — anyone else who can already see the assessment in the UI
// A trainer sees only the work they set themselves.
//
// Teaching a batch is not the same as owning its assessments. A batch can carry
// several trainers — AF-2026-006 has three, one per module — and being attached to
// it used to be enough to read, edit, regrade, unpublish and delete another
// trainer's quiz. One trainer's paper is not their colleagues' to touch.
//
// Two deliberate exceptions, so that tightening this cannot strand work:
//
//   Staff-set work stays visible to the batch's trainers. When an admin or a
//   coordinator sets an assignment, somebody has to mark it, and that somebody is
//   the trainer. Ownership is only enforced between trainers.
//
//   A row with no recorded creator is treated as staff-set. created_by is populated
//   today, but a NULL must fail towards the old behaviour — losing sight of an
//   assessment is worse than seeing one too many, and an ungradeable submission
//   queue would be invisible damage.
async function trainerOwnsAssessment(user, assessment) {
  if (Number(assessment.created_by) === Number(user.id)) return true;
  if (assessment.created_by == null) return true;
  const creator = await db.prepare('SELECT role FROM users WHERE id=?').get(assessment.created_by);
  return !creator || creator.role !== 'trainer';
}

// The same rule as SQL, for the list endpoints that cannot load each row first.
// The id is interpolated as a coerced integer rather than bound, matching inClause()
// above: this fragment is appended to queries whose '?' parameters are positional,
// and slipping an extra placeholder into the middle of one would silently renumber
// the rest.
function trainerOwnSql(alias, userId) {
  const a = alias ? alias + '.' : '';
  const uid = Number(userId) || 0;
  return ` AND (${a}created_by = ${uid} OR ${a}created_by IS NULL`
    + ` OR COALESCE((SELECT u_c.role FROM users u_c WHERE u_c.id = ${a}created_by), '') <> 'trainer')`;
}

async function canSeeAssessment(user, assessment) {
  if (!assessment) return false;
  if (user.role === 'student') {
    // A draft does not exist as far as a student is concerned. Checked here rather
    // than only in the list query because this is also what guards the attachment
    // download links, and an unpublished brief is often the question paper itself.
    if (!isPublished(assessment)) return false;
    const stu = await studentOnRoster(user.id, assessment.batch_id);
    return !!stu;
  }
  if (user.role === 'trainer') {
    const scope = await trainerScope(user.id);
    if (!scope || !scope.batchIds.includes(Number(assessment.batch_id))) return false;
    return await trainerOwnsAssessment(user, assessment);
  }
  return true;
}

// Who may ADD or REMOVE attachments — same people who may create the assessment.
async function canEditAssessment(user, assessment) {
  if (!assessment) return false;
  if (!['admin', 'coordinator', 'trainer'].includes(user.role)) return false;
  if (user.role === 'trainer') {
    const scope = await trainerScope(user.id);
    if (!scope || !scope.batchIds.includes(Number(assessment.batch_id))) return false;
    return await trainerOwnsAssessment(user, assessment);
  }
  return true;
}

// Never leak file_key — it is the S3 path and is not needed by the browser.
function shapeFile(f) {
  return {
    id: f.id,
    assessment_id: f.assessment_id,
    file_name: f.file_name,
    content_type: f.content_type,
    size_bytes: Number(f.size_bytes) || 0,
    uploaded_at: f.uploaded_at,
    uploaded_by_name: f.uploaded_by_name || null,
  };
}

function computeGrade(score, total) {
  const pct = (score / total) * 100;
  if (pct >= 90) return 'A+'; if (pct >= 80) return 'A'; if (pct >= 70) return 'B';
  if (pct >= 60) return 'C'; if (pct >= 50) return 'D'; return 'F';
}

router.get('/', async (req, res) => {
  try {
    const { batch_id } = req.query;
    // A submissions row can now exist purely to hold a student's progress marker, so
    // "submitted" is submitted_at IS NOT NULL — counting rows would count students who
    // only ticked the work as In Progress.
    let q = `SELECT a.*, b.name as batch_name,
      (SELECT COUNT(*) FROM assessment_files af WHERE af.assessment_id=a.id) as attachment_count,
      -- Drives the "Questions (n)" button and the warning on a quiz with no paper yet.
      (SELECT COUNT(*) FROM quiz_questions qq WHERE qq.assessment_id=a.id) as question_count,
      -- How much of the declared total has been given out to questions, so the list
      -- can flag a quiz whose marks do not add up before a student meets it.
      (SELECT COALESCE(SUM(qq.marks),0) FROM quiz_questions qq WHERE qq.assessment_id=a.id) as allocated_marks,
      SUM(CASE WHEN sub.submitted_at IS NOT NULL THEN 1 ELSE 0 END) as submission_count,
      SUM(CASE WHEN sub.score IS NOT NULL THEN 1 ELSE 0 END) as graded_count,
      (SELECT COUNT(*) FROM enrollments e WHERE e.batch_id=a.batch_id) as roster_count,
      ROUND(AVG(sub.score * 100.0 / a.total_marks), 1) as avg_score
      FROM assessments a LEFT JOIN batches b ON a.batch_id=b.id
      LEFT JOIN submissions sub ON sub.assessment_id=a.id WHERE 1=1`;
    const params = [];
    if (batch_id) { q += ' AND a.batch_id=?'; params.push(batch_id); }
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      q += ' AND a.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
      // ...and, of those, only the ones this trainer set. See trainerOwnsAssessment.
      q += trainerOwnSql('a', req.user.id);
    }
    q += ' GROUP BY a.id, b.name ORDER BY a.due_date DESC, a.due_time DESC';
    res.json(await db.prepare(q).all(...params));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /assessments/my — logged-in student's own assessments + their progress
// Scoped to the batches this student is enrolled in, so an assessment set for one
// batch is invisible to every other batch's students.
router.get('/my', async (req, res) => {
  try {
    const info = await studentBatchIds(req.user.id);
    if (!info) return res.status(403).json({ error: 'No student record is linked to your account.' });
    if (!info.batchIds.length) return res.json([]);
    const rows = await db.prepare(`SELECT a.*, b.name as batch_name,
      (SELECT COUNT(*) FROM assessment_files af WHERE af.assessment_id=a.id) as attachment_count,
      -- A quiz with no questions yet, or one whose questions do not yet add up to
      -- its total, must not offer the student a Take Quiz button.
      (SELECT COUNT(*) FROM quiz_questions qq WHERE qq.assessment_id=a.id) as question_count,
      (SELECT COALESCE(SUM(qq.marks),0) FROM quiz_questions qq WHERE qq.assessment_id=a.id) as allocated_marks,
      sub.id as submission_id, sub.score, sub.grade, sub.feedback, sub.submitted_at,
      COALESCE(sub.status,'todo') as work_status, sub.content, sub.links,
      (SELECT COUNT(*) FROM submission_files sf WHERE sf.submission_id=sub.id) as my_file_count
      FROM assessments a LEFT JOIN batches b ON a.batch_id=b.id
      LEFT JOIN submissions sub ON sub.assessment_id=a.id AND sub.student_id=?
      WHERE a.batch_id IN (` + inClause(info.batchIds) + `)
      -- Drafts are invisible: the trainer is still writing the brief or building the
      -- paper. COALESCE keeps every pre-existing assessment visible (see the column's
      -- migration note) rather than hiding rows written before the flag existed.
      AND COALESCE(a.published, TRUE) = TRUE
      ORDER BY a.due_date DESC, a.due_time DESC`).all(info.studentId);
    res.json(rows.map(withheldForStudent));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A quiz is auto-scored the moment it is handed in, so the marks exist long before
// the trainer intends anyone to see them. Everything a student reads goes through
// here: the score, grade and feedback are stripped until the quiz is released, and
// `results_withheld` tells the UI to say so rather than show a blank score.
// Assignments are untouched — they are only ever scored by a human deciding to.
function withheldForStudent(row) {
  const isQuiz = String(row.type || '').toLowerCase() === 'quiz';
  if (!isQuiz || row.results_released) return { ...row, results_withheld: false };
  return { ...row, score: null, grade: null, feedback: null, results_withheld: !!row.submitted_at };
}

router.post('/', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const { batch_id, title, type, due_date, due_time, total_marks, description } = req.body;
    if (!batch_id) return res.status(400).json({ error: 'A batch is required' });
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'A title is required' });
    // Same test PUT already makes, and matched to the CHECK constraint on
    // assessments.type. The column decides which tab the row appears under, so an
    // unrecognised value would create something that shows up in neither list.
    if (type !== undefined && type !== null && type !== '' && !['assignment', 'quiz'].includes(type)) {
      return res.status(400).json({ error: 'Type must be assignment or quiz' });
    }
    // Trainers may only create assessments for the batches they actually teach.
    // Without this a trainer could target any batch_id via a crafted request.
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      const allowed = scope && scope.batchIds.includes(Number(batch_id));
      if (!allowed) return res.status(403).json({ error: 'You can only create assessments for your own batches' });
    }
    const kind = type === 'quiz' ? 'quiz' : 'assignment';
    // `published` is left to the column default (false), so this is a draft: nobody
    // in the batch can see it and nobody is emailed until the trainer presses
    // Publish. That is also why the batch notification that used to fire here has
    // moved to PUT /:id/publish — announcing work students could not yet open told
    // them about something that was still being written.
    const r = await db.prepare('INSERT INTO assessments (batch_id,title,type,due_date,due_time,total_marks,status,description,created_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(batch_id, String(title).trim(), kind, due_date || null, normalizeTime(due_time), total_marks || 100, 'open', description || null, req.user.id);
    res.status(201).json({ id: r.lastInsertRowid, published: false, message: 'Saved as a draft — press Publish when it is ready for students.' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /assessments/files/:fileId — stream one attachment ───────────────────
// Registered before the /:id/* routes for readability; they can't collide because
// "/files/7" and "/7/files" differ in which segment is the literal.
// Opened via window.open / <img src>, neither of which can set an Authorization
// header, so the token may arrive as ?token= (middleware/auth.js accepts it).
router.get('/files/:fileId', async (req, res) => {
  try {
    const f = await db.prepare('SELECT * FROM assessment_files WHERE id=?').get(req.params.fileId);
    if (!f) return res.status(404).json({ error: 'File not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(f.assessment_id);
    if (!(await canSeeAssessment(req.user, a))) return res.status(403).json({ error: 'You do not have access to this file' });
    if (!f.file_key) return res.status(404).json({ error: 'This attachment has no stored file' });
    const obj = await s3.getObject(f.file_key);
    res.setHeader('Content-Type', f.content_type || obj.contentType || 'application/octet-stream');
    if (obj.contentLength != null) res.setHeader('Content-Length', obj.contentLength);
    // inline so images/PDFs/videos play in the browser; the name is kept for saves
    const safeName = (f.file_name || 'file').replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Disposition', 'inline; filename="' + safeName + '"');
    obj.body.pipe(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /assessments/files/:fileId — remove one attachment ────────────────
// The S3 object is intentionally left in place: the bucket is the durable record
// and an accidental delete here stays recoverable.
router.delete('/files/:fileId', async (req, res) => {
  try {
    const f = await db.prepare('SELECT * FROM assessment_files WHERE id=?').get(req.params.fileId);
    if (!f) return res.status(404).json({ error: 'File not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(f.assessment_id);
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot change this assessment' });
    await db.prepare('DELETE FROM assessment_files WHERE id=?').run(f.id);
    res.json({ deleted: true, id: Number(f.id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /assessments/:id/files — list attachments ────────────────────────────
router.get('/:id/files', async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canSeeAssessment(req.user, a))) return res.status(403).json({ error: 'You do not have access to this assessment' });
    const rows = await db.prepare(`SELECT af.*, u.name as uploaded_by_name
      FROM assessment_files af LEFT JOIN users u ON u.id=af.uploaded_by
      WHERE af.assessment_id=? ORDER BY af.id`).all(a.id);
    res.json({ can_edit: await canEditAssessment(req.user, a), files: rows.map(shapeFile) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /assessments/:id/files — attach files ───────────────────────────────
// Any file type. Sent as multipart under the field name "files".
router.post('/:id/files', uploadFiles, async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot add files to this assessment' });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
    if (!s3.isConfigured()) return res.status(503).json({ error: 'File storage (S3) is not configured, so attachments cannot be saved.' });
    // The cap is on the assessment as a whole, not per request — multer only limits
    // one upload at a time, so without this a trainer could attach 5, reopen Edit and
    // attach 5 more, which is not what "up to 5 files" on the form promises.
    const have = Number((await db.prepare('SELECT COUNT(*) c FROM assessment_files WHERE assessment_id=?').get(a.id)).c) || 0;
    if (have + files.length > ATTACH_MAX_FILES) {
      return res.status(400).json({ error: `This assessment already has ${have} file(s); the limit is ${ATTACH_MAX_FILES}.` });
    }

    const saved = [];
    for (const f of files) {
      let stored;
      try { stored = await storeFile(f); }
      catch (e) { return res.status(500).json({ error: 'File storage failed: ' + e.message }); }
      const row = await db.prepare(
        `INSERT INTO assessment_files
           (assessment_id, file_name, file_url, file_key, content_type, size_bytes, uploaded_by)
         VALUES (?,?,?,?,?,?,?) RETURNING *`
      ).get(a.id, f.originalname, stored.file_url, stored.file_key, f.mimetype, f.size, req.user.id);
      saved.push(shapeFile({ ...row, uploaded_by_name: req.user.name || null }));
    }
    res.status(201).json({ files: saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /assessments/:id/detail — everything the View popup shows ────────────
// Staff get the full roster: every student who was ever enrolled in the batch,
// each with their own progress and whether they have handed anything in. That is
// what makes "how many submitted / how many not" answerable, and it is why the
// roster is not filtered to currently-active students.
//
// Students get the same assessment and the same attachments, but only their own
// submission — a classmate's marks are not theirs to read.
router.get('/:id/detail', async (req, res) => {
  try {
    const a = await db.prepare(`SELECT a.*, b.name as batch_name, u.name as created_by_name
      FROM assessments a LEFT JOIN batches b ON b.id=a.batch_id LEFT JOIN users u ON u.id=a.created_by
      WHERE a.id=?`).get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canSeeAssessment(req.user, a))) return res.status(403).json({ error: 'You do not have access to this assessment' });

    const attachments = (await db.prepare(`SELECT af.*, u.name as uploaded_by_name
      FROM assessment_files af LEFT JOIN users u ON u.id=af.uploaded_by
      WHERE af.assessment_id=? ORDER BY af.id`).all(a.id)).map(shapeFile);
    const canEdit = await canEditAssessment(req.user, a);

    if (req.user.role === 'student') {
      const info = await studentBatchIds(req.user.id);
      const mine = await db.prepare('SELECT * FROM submissions WHERE assessment_id=? AND student_id=?').get(a.id, info.studentId);
      let shaped = mine ? await shapeSubmission(mine) : null;
      // Same gate as GET /my — the detail screen is the other way a student could
      // read a quiz score before it was meant to be visible.
      const held = String(a.type || '').toLowerCase() === 'quiz' && !a.results_released;
      if (shaped && held) shaped = { ...shaped, score: null, grade: null, feedback: null, results_withheld: !!shaped.submitted_at };
      return res.json({
        assessment: a, can_edit: false, attachments,
        my_submission: shaped,
      });
    }

    const roster = await db.prepare(`
      SELECT r.*, sub.id AS submission_id, COALESCE(sub.status,'todo') AS work_status,
             sub.submitted_at, sub.content, sub.links, sub.score, sub.grade, sub.feedback, sub.graded_at,
             (SELECT COUNT(*) FROM submission_files sf WHERE sf.submission_id=sub.id) AS file_count
        FROM (${ROSTER_SQL}) r
        LEFT JOIN submissions sub ON sub.assessment_id=? AND sub.student_id=r.student_id
       ORDER BY COALESCE(r.student_name, r.student_code)`).all(a.batch_id, a.batch_id, a.id);

    const submitted = roster.filter(r => r.submitted_at).length;
    res.json({
      assessment: a, can_edit: canEdit, attachments,
      counts: {
        roster: roster.length,
        submitted,
        not_submitted: roster.length - submitted,
        graded: roster.filter(r => r.score !== null && r.score !== undefined).length,
        todo: roster.filter(r => !r.submitted_at && r.work_status === 'todo').length,
        in_progress: roster.filter(r => !r.submitted_at && r.work_status === 'in_progress').length,
        // Students no longer in the batch are still on the roster by design, but the
        // UI should be able to say so rather than leave staff chasing someone who left.
        past_students: roster.filter(r => r.enrollment_status !== 'active').length,
      },
      roster: roster.map(r => ({
        student_id: r.student_id, student_name: r.student_name, student_code: r.student_code,
        enrollment_status: r.enrollment_status, ended_date: r.ended_date,
        submission_id: r.submission_id, work_status: r.work_status,
        submitted_at: r.submitted_at, content: r.content, links: r.links,
        score: r.score, grade: r.grade, feedback: r.feedback, graded_at: r.graded_at,
        file_count: Number(r.file_count) || 0,
      })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /assessments/:id — edit an assessment (admin, coordinator, trainer) ───
// The batch is deliberately NOT editable. Students see an assessment because it
// belongs to their batch, and submissions are already attached to it; moving it to
// another batch would hand one batch's work to a different set of students and
// strand the existing submissions with people who can no longer see them.
router.put('/:id', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot edit this assessment' });

    const { title, type, due_date, due_time, total_marks, description, status } = req.body;
    if (title !== undefined && !String(title).trim()) return res.status(400).json({ error: 'A title is required' });
    if (type !== undefined && !['assignment', 'quiz'].includes(type)) return res.status(400).json({ error: 'Type must be assignment or quiz' });

    // Total marks is the denominator every grade was computed against, so lowering it
    // below a mark already awarded would leave a student with more than full marks.
    const nextMarks = total_marks === undefined ? a.total_marks : (parseInt(total_marks) || 0);
    if (nextMarks <= 0) return res.status(400).json({ error: 'Total marks must be greater than zero' });
    if (nextMarks !== a.total_marks) {
      const top = await db.prepare('SELECT MAX(score) m FROM submissions WHERE assessment_id=? AND score IS NOT NULL').get(a.id);
      if (top && top.m !== null && Number(top.m) > nextMarks) {
        return res.status(400).json({ error: `Total marks cannot be less than ${top.m} — a submission has already been graded at that score.` });
      }
      // A quiz's questions have to add up to its total, so the total cannot be
      // pulled down under the marks already given out to questions.
      if (String(a.type || '').toLowerCase() === 'quiz') {
        const st = await quizMarksState(a.id);
        if (st.allocated > nextMarks) {
          return res.status(400).json({ error: `The questions on this quiz already carry ${st.allocated} marks, so the total cannot be less than that. Lower the question marks first.` });
        }
      }
    }

    await db.prepare(`UPDATE assessments SET title=?, type=?, due_date=?, due_time=?, total_marks=?, description=?, status=? WHERE id=?`)
      .run(
        title === undefined ? a.title : String(title).trim(),
        type === undefined ? a.type : type,
        due_date === undefined ? a.due_date : (due_date || null),
        due_time === undefined ? a.due_time : normalizeTime(due_time),
        nextMarks,
        description === undefined ? a.description : (description || null),
        status === undefined ? a.status : status,
        a.id
      );

    // Regrade against the new denominator so the letter grade still matches the score.
    if (nextMarks !== a.total_marks) {
      const graded = await db.prepare('SELECT id, score FROM submissions WHERE assessment_id=? AND score IS NOT NULL').all(a.id);
      for (const g of graded) {
        await db.prepare('UPDATE submissions SET grade=? WHERE id=?').run(computeGrade(g.score, nextMarks), g.id);
      }
    }
    res.json({ message: 'Assessment updated', regraded: nextMarks !== a.total_marks });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /assessments/:id ──────────────────────────────────────────────────
// Refused once students have handed work in: deleting would destroy their
// submissions and any marks already given. Close it instead.
router.delete('/:id', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot delete this assessment' });
    const handed = await db.prepare('SELECT COUNT(*) c FROM submissions WHERE assessment_id=? AND submitted_at IS NOT NULL').get(a.id);
    if (Number(handed.c) > 0) {
      return res.status(400).json({ error: `${handed.c} student(s) have already submitted, so this assessment cannot be deleted. Set its status to closed instead.` });
    }
    // Progress-only rows carry no work, so they go with it.
    await db.prepare('DELETE FROM submissions WHERE assessment_id=?').run(a.id);
    await db.prepare('DELETE FROM assessment_files WHERE assessment_id=?').run(a.id);
    await db.prepare('DELETE FROM assessments WHERE id=?').run(a.id);
    res.json({ deleted: true, id: Number(a.id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /assessments/:id/copy — reuse an assessment in another batch ────────
// An assessment belongs to exactly one batch, so a trainer running the same course
// for three batches otherwise rebuilds the same brief three times and re-uploads
// the same question paper three times.
//
// The attachments are copied as NEW S3 objects rather than as extra rows pointing
// at the original keys. Sharing keys would be cheaper, but then deleting the file
// from one batch would delete the object out from under the other batch's students,
// who would be left with a row that 404s. Independent copies mean each batch owns
// its material outright, which is also what "copy" implies to the person clicking it.
router.post('/:id/copy', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const src = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!src) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, src))) return res.status(403).json({ error: 'You cannot copy this assessment' });

    const { batch_id, due_date, due_time, title } = req.body;
    if (!batch_id) return res.status(400).json({ error: 'Choose a batch to copy this assessment into' });
    if (Number(batch_id) === Number(src.batch_id)) {
      return res.status(400).json({ error: 'That is the batch this assessment is already in — choose a different one' });
    }
    const target = await db.prepare('SELECT id, name FROM batches WHERE id=?').get(batch_id);
    if (!target) return res.status(404).json({ error: 'That batch no longer exists' });
    // Same scope rule as creating from scratch: copying must not become a way for a
    // trainer to plant work in a batch they do not teach.
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      if (!(scope && scope.batchIds.includes(Number(batch_id)))) {
        return res.status(403).json({ error: 'You can only copy into your own batches' });
      }
    }

    // The copy starts open with no submissions, whatever state the original is in —
    // copying a closed assessment is how a trainer reuses last term's paper.
    // It also starts as a draft even when the original is published, because the new
    // batch's copy usually needs a different due date and, for a quiz, a paper of its
    // own — none of which the students should watch being assembled.
    const newTitle = (title && String(title).trim()) || src.title;
    const newDue = due_date === undefined ? src.due_date : (due_date || null);
    const newDueTime = due_time === undefined ? src.due_time : normalizeTime(due_time);
    const ins = await db.prepare(
      `INSERT INTO assessments (batch_id,title,type,due_date,due_time,total_marks,status,description,created_by)
       VALUES (?,?,?,?,?,?,'open',?,?) RETURNING id`
    ).get(batch_id, newTitle, src.type, newDue, newDueTime, src.total_marks, src.description, req.user.id);

    // Attachments are best-effort: a copied assessment with no files is recoverable
    // (the trainer re-uploads), but failing the whole request after the row is in
    // would leave them unsure what actually happened.
    const files = await db.prepare('SELECT * FROM assessment_files WHERE assessment_id=?').all(src.id);
    let copied = 0, skipped = 0;
    for (const f of files) {
      if (!f.file_key) { skipped++; continue; }
      try {
        const destKey = `assessments/${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${(f.file_name || 'file').replace(/[^\w.\-]+/g, '_').slice(-80)}`;
        const url = await s3.copyObject(f.file_key, destKey);
        await db.prepare(
          `INSERT INTO assessment_files (assessment_id, file_name, file_url, file_key, content_type, size_bytes, uploaded_by)
           VALUES (?,?,?,?,?,?,?)`
        ).run(ins.id, f.file_name, url, destKey, f.content_type, f.size_bytes, req.user.id);
        copied++;
      } catch (e) { skipped++; }
    }

    // No batch notification here any more — the copy is a draft, so there is nothing
    // for its students to open yet. Publishing it is what tells them.

    res.status(201).json({
      id: ins.id,
      published: false,
      message: `Copied to ${target.name} as a draft` + (copied ? ` with ${copied} file(s)` : ''),
      files_copied: copied,
      files_skipped: skipped,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Quiz questions ───────────────────────────────────────────────────────────
// This is where a quiz stops being a kind of assignment. An assignment is a brief
// that work is handed in against; a quiz is a paper the student answers in the
// browser, question by question, and the objective questions mark themselves.
const QUESTION_TYPES = ['mcq', 'truefalse', 'multiselect', 'description'];
// Everything except 'description' can be scored without a human reading it.
const OBJECTIVE_TYPES = ['mcq', 'truefalse', 'multiselect'];

// A quiz's paper freezes the moment the first student hands it in. Editing a
// question after that would leave earlier attempts marked against a paper that no
// longer exists — the student answered one thing and is scored on another. The
// title, due date, status and attachments stay editable; only the questions lock.
async function quizAnswerCount(assessmentId) {
  const r = await db.prepare('SELECT COUNT(*) c FROM submissions WHERE assessment_id=? AND submitted_at IS NOT NULL').get(assessmentId);
  return Number(r.c) || 0;
}

// The trainer declares the quiz's total up front and then shares it out over the
// questions, so the total is never rewritten from the questions — the questions are
// measured against it. Over-allocating is refused at the point of saving, and a
// paper that is still short of its total cannot be sat.
async function quizMarksState(assessmentId) {
  const a = await db.prepare('SELECT total_marks FROM assessments WHERE id=?').get(assessmentId);
  const r = await db.prepare('SELECT COALESCE(SUM(marks),0) s, COUNT(*) c FROM quiz_questions WHERE assessment_id=?').get(assessmentId);
  const total = Number(a && a.total_marks) || 0;
  const allocated = Number(r.s) || 0;
  const count = Number(r.c) || 0;
  return { total, allocated, remaining: total - allocated, count, balanced: count > 0 && allocated === total };
}

// Returns an error message if this question's marks will not fit in what is left,
// or null if they will. `replacing` is what the question being edited currently
// carries; those marks go back in the pot first, so raising a question from 2 to 3
// needs one spare mark, not three.
function quizMarksFit(state, marks, replacing) {
  const freed = Number(replacing) || 0;
  const would = state.allocated - freed + marks;
  if (would <= state.total) return null;
  const left = state.total - (state.allocated - freed);
  if (left <= 0) {
    return `All ${state.total} marks are already given out. Lower another question's marks, or raise the quiz total, before adding this one.`;
  }
  return `That would come to ${would} marks out of ${state.total}. Only ${left} mark${left === 1 ? '' : 's'} ${left === 1 ? 'is' : 'are'} left to give out.`;
}

// One shape for the marks tally wherever it is returned, so the builder reads the
// same four fields whether it just added, edited or removed a question.
function quizMarksPayload(state) {
  return {
    total_marks: state.total,
    allocated_marks: state.allocated,
    remaining_marks: state.remaining,
    marks_balanced: state.balanced,
  };
}

// Validates and normalises one question's payload. Returns { error } or { value }.
// Normalising here rather than at each call site means create and update cannot
// drift apart on what counts as a valid question.
function normalizeQuestion(body) {
  const type = String(body.question_type || '').toLowerCase();
  if (!QUESTION_TYPES.includes(type)) {
    return { error: 'Choose a question type: multiple choice, true/false, multi-select or description' };
  }
  const text = String(body.question_text || '').trim();
  if (!text) return { error: 'Enter the question' };
  const marks = Number(body.marks);
  if (!Number.isFinite(marks) || marks < 1) return { error: 'Marks must be at least 1' };

  if (type === 'description') {
    // No options by design — this is the type a human has to read and mark.
    return { value: { type, text, marks: Math.round(marks), options: [] } };
  }

  let opts = Array.isArray(body.options) ? body.options : [];
  opts = opts
    .map(o => ({ option_text: String((o && o.option_text) || '').trim(), is_correct: !!(o && o.is_correct) }))
    .filter(o => o.option_text);

  if (type === 'truefalse') {
    // The two options are supplied by the server rather than trusted from the
    // client, so a true/false question cannot arrive with three choices or with
    // both of them renamed.
    const correctIsTrue = opts.length
      ? !!(opts.find(o => o.is_correct) || {}).option_text.match(/^true$/i)
      : !!body.correct_is_true;
    if (opts.length && !opts.some(o => o.is_correct)) return { error: 'Mark either True or False as the correct answer' };
    return { value: { type, text, marks: Math.round(marks), options: [
      { option_text: 'True',  is_correct: correctIsTrue },
      { option_text: 'False', is_correct: !correctIsTrue },
    ] } };
  }

  if (opts.length < 2) return { error: 'Add at least two options' };
  const nCorrect = opts.filter(o => o.is_correct).length;
  if (type === 'mcq' && nCorrect !== 1) {
    return { error: 'A multiple-choice question needs exactly one correct option — use multi-select for more than one' };
  }
  if (type === 'multiselect' && nCorrect < 1) return { error: 'Tick at least one correct option' };
  return { value: { type, text, marks: Math.round(marks), options: opts } };
}

async function loadQuestions(assessmentId, includeAnswers) {
  const qs = await db.prepare('SELECT * FROM quiz_questions WHERE assessment_id=? ORDER BY position, id').all(assessmentId);
  if (!qs.length) return [];
  const opts = await db.prepare(`SELECT o.* FROM quiz_options o
    JOIN quiz_questions q ON q.id=o.question_id WHERE q.assessment_id=? ORDER BY o.position, o.id`).all(assessmentId);
  return qs.map(q => ({
    id: q.id, assessment_id: q.assessment_id, position: q.position,
    question_type: q.question_type, question_text: q.question_text, marks: Number(q.marks) || 0,
    options: opts.filter(o => Number(o.question_id) === Number(q.id)).map(o => ({
      id: o.id, option_text: o.option_text,
      // The answer key is stripped for students. Without this, "view source" on the
      // quiz page is the answer sheet.
      ...(includeAnswers ? { is_correct: !!o.is_correct } : {}),
    })),
  }));
}

// GET /assessments/:id/questions — the paper.
// Staff who may edit get the answer key; everyone else (i.e. the student sitting
// it) gets the questions only.
router.get('/:id/questions', async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canSeeAssessment(req.user, a))) return res.status(403).json({ error: 'You do not have access to this quiz' });
    const canEdit = await canEditAssessment(req.user, a);
    const answered = await quizAnswerCount(a.id);
    const marks = await quizMarksState(a.id);
    res.json({
      assessment: { id: a.id, title: a.title, type: a.type, total_marks: a.total_marks, status: a.status, due_date: a.due_date, due_time: a.due_time },
      questions: await loadQuestions(a.id, canEdit),
      can_edit: canEdit,
      // The builder shows how much of the declared total is still to be given out,
      // and refuses to call the paper finished until nothing is left over.
      ...quizMarksPayload(marks),
      // The UI disables the editor on this rather than guessing, so the reason a
      // question cannot be changed is the same on both sides.
      locked: answered > 0,
      answered_count: answered,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /assessments/:id/questions — add one question to the paper.
router.post('/:id/questions', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot edit this quiz' });
    if (String(a.type).toLowerCase() !== 'quiz') return res.status(400).json({ error: 'Questions can only be added to a quiz' });
    if (await quizAnswerCount(a.id)) return res.status(400).json({ error: 'Students have already sat this quiz, so its questions can no longer be changed.' });
    const norm = normalizeQuestion(req.body);
    if (norm.error) return res.status(400).json({ error: norm.error });
    const { type, text, marks, options } = norm.value;
    const fit = quizMarksFit(await quizMarksState(a.id), marks, 0);
    if (fit) return res.status(400).json({ error: fit });
    const posRow = await db.prepare('SELECT COALESCE(MAX(position),0) p FROM quiz_questions WHERE assessment_id=?').get(a.id);
    const q = await db.prepare(`INSERT INTO quiz_questions (assessment_id, position, question_type, question_text, marks, created_by)
      VALUES (?,?,?,?,?,?) RETURNING id`).get(a.id, Number(posRow.p) + 1, type, text, marks, req.user.id);
    for (let i = 0; i < options.length; i++) {
      await db.prepare('INSERT INTO quiz_options (question_id, position, option_text, is_correct) VALUES (?,?,?,?)')
        .run(q.id, i + 1, options[i].option_text, options[i].is_correct);
    }
    const after = await quizMarksState(a.id);
    res.status(201).json({ id: q.id, message: 'Question added', ...quizMarksPayload(after) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /assessments/questions/:qid — replace one question, options and all.
// The options are deleted and re-inserted rather than diffed: an option's id is
// meaningless once its text changes, and no answer can reference them yet because
// the paper is locked as soon as anyone submits.
router.put('/questions/:qid', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const q = await db.prepare('SELECT * FROM quiz_questions WHERE id=?').get(req.params.qid);
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(q.assessment_id);
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot edit this quiz' });
    if (await quizAnswerCount(a.id)) return res.status(400).json({ error: 'Students have already sat this quiz, so its questions can no longer be changed.' });
    const norm = normalizeQuestion(req.body);
    if (norm.error) return res.status(400).json({ error: norm.error });
    const { type, text, marks, options } = norm.value;
    const fit = quizMarksFit(await quizMarksState(a.id), marks, q.marks);
    if (fit) return res.status(400).json({ error: fit });
    await db.prepare('UPDATE quiz_questions SET question_type=?, question_text=?, marks=? WHERE id=?').run(type, text, marks, q.id);
    await db.prepare('DELETE FROM quiz_options WHERE question_id=?').run(q.id);
    for (let i = 0; i < options.length; i++) {
      await db.prepare('INSERT INTO quiz_options (question_id, position, option_text, is_correct) VALUES (?,?,?,?)')
        .run(q.id, i + 1, options[i].option_text, options[i].is_correct);
    }
    res.json({ message: 'Question updated', ...quizMarksPayload(await quizMarksState(a.id)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /assessments/questions/:qid
router.delete('/questions/:qid', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const q = await db.prepare('SELECT * FROM quiz_questions WHERE id=?').get(req.params.qid);
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(q.assessment_id);
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot edit this quiz' });
    if (await quizAnswerCount(a.id)) return res.status(400).json({ error: 'Students have already sat this quiz, so its questions can no longer be changed.' });
    await db.prepare('DELETE FROM quiz_questions WHERE id=?').run(q.id);   // options cascade
    res.json({ message: 'Question removed', ...quizMarksPayload(await quizMarksState(a.id)) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /assessments/questions/:qid/move — nudge one question up or down.
// Swaps positions with its neighbour rather than renumbering the paper, so two
// trainers reordering at once cannot interleave into a scrambled order.
router.put('/questions/:qid/move', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const dir = String(req.body.direction || '').toLowerCase();
    if (!['up', 'down'].includes(dir)) return res.status(400).json({ error: 'Direction must be up or down' });
    const q = await db.prepare('SELECT * FROM quiz_questions WHERE id=?').get(req.params.qid);
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(q.assessment_id);
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot edit this quiz' });
    if (await quizAnswerCount(a.id)) return res.status(400).json({ error: 'Students have already sat this quiz, so its questions can no longer be changed.' });
    const neighbour = await db.prepare(
      dir === 'up'
        ? 'SELECT * FROM quiz_questions WHERE assessment_id=? AND (position < ? OR (position = ? AND id < ?)) ORDER BY position DESC, id DESC LIMIT 1'
        : 'SELECT * FROM quiz_questions WHERE assessment_id=? AND (position > ? OR (position = ? AND id > ?)) ORDER BY position ASC, id ASC LIMIT 1'
    ).get(a.id, q.position, q.position, q.id);
    if (!neighbour) return res.json({ message: 'Already at the end' });
    await db.prepare('UPDATE quiz_questions SET position=? WHERE id=?').run(neighbour.position, q.id);
    await db.prepare('UPDATE quiz_questions SET position=? WHERE id=?').run(q.position, neighbour.id);
    res.json({ message: 'Moved' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /assessments/:id/release-results — show or re-hide a quiz's marks.
// Deliberately a separate, explicit action rather than a side effect of marking:
// a trainer part-way through marking a batch of papers should not be releasing
// results one student at a time while the rest are still sitting the quiz.
router.put('/:id/release-results', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot edit this quiz' });
    if (String(a.type).toLowerCase() !== 'quiz') return res.status(400).json({ error: 'Only quiz results are withheld; assignment marks are visible as soon as they are given.' });
    const release = req.body.released === undefined ? true : !!req.body.released;
    await db.prepare('UPDATE assessments SET results_released=? WHERE id=?').run(release, a.id);
    res.json({ released: release, message: release ? 'Results released to students' : 'Results hidden from students' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /assessments/:id/publish — make the work visible to the batch, or pull it back.
//
// This is the moment an assessment stops being the trainer's draft and becomes the
// batch's work: it appears in every student's list, its attachments become
// downloadable, and the "new work has been set" email goes out. Everything before
// this point — writing the brief, uploading the paper, building and balancing the
// quiz questions — now happens in private.
router.put('/:id/publish', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(req.params.id);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot publish this assessment' });
    const publish = req.body.published === undefined ? true : !!req.body.published;

    if (publish) {
      // Publishing is a promise to the batch that the work is there to be done, so a
      // quiz that cannot actually be sat must not go out. Both of these are already
      // refused at the moment a student presses Take Quiz; catching them here means
      // the trainer hears about it instead of the students.
      if (String(a.type || '').toLowerCase() === 'quiz') {
        const st = await quizMarksState(a.id);
        if (!st.count) return res.status(400).json({ error: 'This quiz has no questions yet, so there is nothing for students to sit. Add the questions first.' });
        if (!st.balanced) {
          return res.status(400).json({ error: `The questions add up to ${st.allocated} of ${st.total} marks. Finish giving out the marks before publishing.` });
        }
      }
      if (!a.due_date) return res.status(400).json({ error: 'Set a due date before publishing, so students know when the work is expected.' });
    } else if (!isPublished(a)) {
      return res.json({ published: false, message: 'This is already a draft' });
    }

    // published_at records the FIRST time it went out and is never overwritten. That
    // is what makes unpublishing to fix a typo safe: republishing does not email the
    // batch a second time about work they were told about days ago.
    const firstTime = publish && !a.published_at;
    await db.prepare(
      firstTime
        ? "UPDATE assessments SET published=?, published_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?"
        : 'UPDATE assessments SET published=? WHERE id=?'
    ).run(publish, a.id);

    if (firstTime) {
      // Fire-and-forget, as at creation: a mail outage must not fail the publish and
      // leave the trainer unsure whether the batch can see the work.
      const batch = await db.prepare('SELECT name FROM batches WHERE id=?').get(a.batch_id);
      notify.notifyBatchAssignmentAssigned(a.batch_id, {
        assessmentTitle: a.title,
        batchName: batch ? batch.name : '',
        dueDate: dueMoment(a),
        totalMarks: a.total_marks,
        kind: String(a.type || '').toLowerCase() === 'quiz' ? 'quiz' : 'assignment',
      });
    }

    res.json({
      published: publish,
      notified: firstTime,
      message: publish
        ? (firstTime ? 'Published — the batch can see it now and has been emailed.' : 'Published — the batch can see it again.')
        : 'Unpublished — students can no longer see this. Work already handed in is untouched.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Student submission ───────────────────────────────────────────────────────
// Finds or creates this student's single row for the assessment. Created with
// submitted_at NULL on purpose: the row may exist only to hold a progress marker
// or to hang uploaded files off, and nothing counts as submitted until the student
// actually hands it in.
async function ensureSubmissionRow(assessmentId, studentId) {
  const existing = await db.prepare('SELECT * FROM submissions WHERE assessment_id=? AND student_id=?').get(assessmentId, studentId);
  if (existing) return existing;
  // ON CONFLICT covers the double-click / two-tabs race that the unique index now
  // rejects; without it the second request would surface as a 500.
  await db.prepare(`INSERT INTO submissions (assessment_id, student_id, status, submitted_at)
                    VALUES (?,?, 'todo', NULL) ON CONFLICT (assessment_id, student_id) DO NOTHING`).run(assessmentId, studentId);
  return await db.prepare('SELECT * FROM submissions WHERE assessment_id=? AND student_id=?').get(assessmentId, studentId);
}

async function shapeSubmission(sub) {
  if (!sub) return null;
  const files = await db.prepare(`SELECT sf.*, u.name as uploaded_by_name
    FROM submission_files sf LEFT JOIN users u ON u.id=sf.uploaded_by
    WHERE sf.submission_id=? ORDER BY sf.id`).all(sub.id);
  return {
    id: sub.id, assessment_id: sub.assessment_id, student_id: sub.student_id,
    status: sub.status || 'todo', content: sub.content, links: sub.links,
    submitted_at: sub.submitted_at, updated_at: sub.updated_at,
    score: sub.score, grade: sub.grade, feedback: sub.feedback, graded_at: sub.graded_at,
    files: files.map(f => ({
      id: f.id, submission_id: f.submission_id, file_name: f.file_name,
      content_type: f.content_type, size_bytes: Number(f.size_bytes) || 0,
      uploaded_at: f.uploaded_at, uploaded_by_name: f.uploaded_by_name || null,
    })),
  };
}

// Resolves the caller to a student who is on this assessment's roster, or returns
// the HTTP error to send. Every student-facing route below goes through it, so the
// batch check cannot be forgotten on one of them.
async function requireRosteredStudent(req, assessmentId) {
  const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(assessmentId);
  if (!a) return { error: { code: 404, message: 'Assessment not found' } };
  // Answered as "not found" rather than "not published": a draft should not be
  // discoverable by guessing ids, and a student who has never been shown the work
  // has no reason to be told it is being prepared.
  if (!isPublished(a)) return { error: { code: 404, message: 'Assessment not found' } };
  const info = await studentBatchIds(req.user.id);
  if (!info) return { error: { code: 403, message: 'Only students can submit work.' } };
  if (!info.batchIds.includes(Number(a.batch_id))) {
    return { error: { code: 403, message: 'This assessment was not set for your batch.' } };
  }
  return { assessment: a, studentId: info.studentId };
}

// ── PUT /assessments/:id/my-status — todo / in_progress / done ───────────────
// The student's own tracker. Marking it done does NOT submit: 'done' is how the
// student sees their work, submitting is the act that hands it to the trainer, and
// conflating them would let an empty row be counted as work received.
router.put('/:id/my-status', async (req, res) => {
  try {
    const r = await requireRosteredStudent(req, req.params.id);
    if (r.error) return res.status(r.error.code).json({ error: r.error.message });
    const status = String(req.body.status || '');
    if (!['todo', 'in_progress', 'done'].includes(status)) {
      return res.status(400).json({ error: 'Status must be todo, in_progress or done' });
    }
    const row = await ensureSubmissionRow(r.assessment.id, r.studentId);
    await db.prepare("UPDATE submissions SET status=?, updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(status, row.id);
    res.json({ status, submission_id: row.id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /assessments/:id/my-submission ───────────────────────────────────────
router.get('/:id/my-submission', async (req, res) => {
  try {
    const r = await requireRosteredStudent(req, req.params.id);
    if (r.error) return res.status(r.error.code).json({ error: r.error.message });
    const sub = await db.prepare('SELECT * FROM submissions WHERE assessment_id=? AND student_id=?').get(r.assessment.id, r.studentId);
    res.json({ submission: await shapeSubmission(sub) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /assessments/:id/submit — hand the work in ──────────────────────────
// Upserts the student's single row rather than inserting: re-submitting replaces
// the earlier answer instead of adding a second row that would be counted (and
// graded) twice. Re-submission is refused once the work has been marked, because
// changing an answer after it has been graded would leave the mark describing
// something the trainer never saw.
router.post('/:id/submit', async (req, res) => {
  try {
    const r = await requireRosteredStudent(req, req.params.id);
    if (r.error) return res.status(r.error.code).json({ error: r.error.message });
    const { content, links } = req.body;
    // Closing is the non-destructive alternative to deleting: it stops new work
    // arriving while leaving every existing submission and mark intact. Enforced
    // here rather than only hidden in the UI, since the endpoint is reachable
    // directly.
    if (r.assessment.status === 'closed') {
      return res.status(400).json({ error: 'This assessment has been closed and is no longer accepting submissions.' });
    }
    const row = await ensureSubmissionRow(r.assessment.id, r.studentId);
    if (row.score !== null && row.score !== undefined) {
      return res.status(400).json({ error: 'This submission has already been graded and can no longer be changed.' });
    }
    const fileCount = Number((await db.prepare('SELECT COUNT(*) c FROM submission_files WHERE submission_id=?').get(row.id)).c) || 0;
    const hasText = content && String(content).trim();
    const hasLinks = links && String(links).trim();
    if (!hasText && !hasLinks && !fileCount) {
      return res.status(400).json({ error: 'Add a file, a link or some text before submitting.' });
    }
    await db.prepare(`UPDATE submissions SET content=?, links=?, status='done',
        submitted_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
        updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`)
      .run(hasText ? String(content).trim() : null, hasLinks ? String(links).trim() : null, row.id);
    const saved = await db.prepare('SELECT * FROM submissions WHERE id=?').get(row.id);
    res.status(201).json({
      id: row.id,
      message: row.submitted_at ? 'Submission updated' : 'Submitted successfully',
      // Compared to the minute now that a deadline can carry a time. A due date with
      // no time set is treated as the end of that day, so nothing that was on time
      // before becomes late.
      late: !!(dueMoment(r.assessment) && saved.submitted_at && saved.submitted_at.slice(0, 16) > dueMoment(r.assessment)),
      submission: await shapeSubmission(saved),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /assessments/:id/attempt — student sits the quiz ────────────────────
// The quiz counterpart of /submit. It writes the same submissions row, so a quiz
// attempt IS a submission: one grading queue, one score, one "did they hand it in"
// test across the whole app.
//
// One attempt only. A quiz is a sitting, not a draft, and results are withheld
// until the trainer releases them precisely so nobody can probe for the answers —
// letting a student re-take it would undo that. Re-taking therefore needs the
// trainer to clear the attempt, which is a deliberate act.
router.post('/:id/attempt', async (req, res) => {
  try {
    const r = await requireRosteredStudent(req, req.params.id);
    if (r.error) return res.status(r.error.code).json({ error: r.error.message });
    const a = r.assessment;
    if (String(a.type).toLowerCase() !== 'quiz') return res.status(400).json({ error: 'This is not a quiz' });
    if (a.status === 'closed') return res.status(400).json({ error: 'This quiz has been closed and is no longer accepting attempts.' });

    const questions = await loadQuestions(a.id, true);
    if (!questions.length) return res.status(400).json({ error: 'This quiz has no questions yet.' });
    // The paper is only ready once its questions add up to the total the trainer
    // set. Sitting a half-built paper would score everyone out of a total the marks
    // on screen cannot reach.
    const marksState = await quizMarksState(a.id);
    if (!marksState.balanced) {
      return res.status(400).json({ error: 'This quiz is not ready yet — its questions do not add up to the total marks. Please check with your trainer.' });
    }

    const row = await ensureSubmissionRow(a.id, r.studentId);
    if (row.submitted_at) return res.status(400).json({ error: 'You have already sat this quiz.' });

    // Index the submitted answers by question so unanswered questions are scored as
    // zero rather than skipped — leaving a question blank is an answer of sorts, and
    // the marks have to add up to the paper's total either way.
    const given = new Map();
    for (const ans of (Array.isArray(req.body.answers) ? req.body.answers : [])) {
      if (ans && ans.question_id != null) given.set(Number(ans.question_id), ans);
    }

    let autoAwarded = 0;
    let needsHuman = false;
    for (const q of questions) {
      const ans = given.get(Number(q.id)) || {};
      const isObjective = OBJECTIVE_TYPES.includes(q.question_type);
      let selected = Array.isArray(ans.selected_option_ids) ? ans.selected_option_ids.map(Number).filter(Number.isFinite) : [];
      // Only ids that actually belong to this question — otherwise a crafted request
      // could score itself with an option id borrowed from another question.
      const validIds = new Set(q.options.map(o => Number(o.id)));
      selected = [...new Set(selected.filter(id => validIds.has(id)))];
      const text = ans.answer_text != null ? String(ans.answer_text).trim() : null;

      let awarded = null;
      if (isObjective) {
        const correct = q.options.filter(o => o.is_correct).map(o => Number(o.id)).sort((x, y) => x - y);
        const picked = [...selected].sort((x, y) => x - y);
        // All-or-nothing: every correct option and no incorrect one. Part marks for a
        // partly-right multi-select would need a rule about how much a wrong tick
        // costs, which is a marking policy rather than a default.
        const right = correct.length === picked.length && correct.every((id, i) => id === picked[i]);
        awarded = right ? Number(q.marks) || 0 : 0;
        autoAwarded += awarded;
      } else {
        needsHuman = true;   // description — the trainer marks this one
      }

      await db.prepare(`INSERT INTO quiz_answers (submission_id, question_id, answer_text, selected_option_ids, awarded_marks, auto_scored)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT (submission_id, question_id) DO UPDATE SET
          answer_text=EXCLUDED.answer_text, selected_option_ids=EXCLUDED.selected_option_ids,
          awarded_marks=EXCLUDED.awarded_marks, auto_scored=EXCLUDED.auto_scored`)
        .run(row.id, q.id, isObjective ? null : text, JSON.stringify(selected), awarded, isObjective);
    }

    // A quiz made only of objective questions is finished the moment it is handed
    // in, so it is scored and graded here and never reaches the grading queue. One
    // description question is enough to send the whole paper to the trainer, with
    // the objective marks already banked so they only mark what needs a human.
    const total = Number(a.total_marks) || questions.reduce((s, q) => s + (Number(q.marks) || 0), 0) || 1;
    if (needsHuman) {
      await db.prepare(`UPDATE submissions SET status='done',
          submitted_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
          updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`).run(row.id);
    } else {
      await db.prepare(`UPDATE submissions SET status='done', score=?, grade=?,
          submitted_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
          graded_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS'),
          updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?`)
        .run(autoAwarded, computeGrade(autoAwarded, total), row.id);
    }

    const saved = await db.prepare('SELECT * FROM submissions WHERE id=?').get(row.id);
    // Deliberately no score in the response. Results stay hidden until the trainer
    // releases them, so that students sitting the same quiz at different times
    // cannot pass the answers along.
    res.status(201).json({
      id: row.id,
      message: 'Quiz submitted',
      awaiting_marking: needsHuman,
      late: !!(a.due_date && saved.submitted_at && saved.submitted_at.slice(0, 10) > a.due_date),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /assessments/submissions/:id/answers — one student's paper ───────────
// For the trainer marking it. Includes the answer key and what the student picked,
// so a description answer can be marked next to the question it belongs to.
router.get('/submissions/:id/answers', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    const sub = await db.prepare('SELECT * FROM submissions WHERE id=?').get(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Submission not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(sub.assessment_id);
    if (!(await canEditAssessment(req.user, a))) return res.status(403).json({ error: 'You cannot view this submission' });
    const questions = await loadQuestions(a.id, true);
    const answers = await db.prepare('SELECT * FROM quiz_answers WHERE submission_id=?').all(sub.id);
    const byQ = new Map(answers.map(x => [Number(x.question_id), x]));
    res.json({
      assessment: { id: a.id, title: a.title, total_marks: a.total_marks },
      // feedback comes back so that re-opening a paper that has already been marked
      // shows what was written last time. Without it the box opens empty and saving
      // again silently wipes the feedback the student was given.
      submission: { id: sub.id, score: sub.score, grade: sub.grade, feedback: sub.feedback, submitted_at: sub.submitted_at },
      questions: questions.map(q => {
        const ans = byQ.get(Number(q.id));
        let selected = [];
        try { selected = ans && ans.selected_option_ids ? JSON.parse(ans.selected_option_ids) : []; } catch (e) { selected = []; }
        return {
          ...q,
          answer_id: ans ? ans.id : null,
          answer_text: ans ? ans.answer_text : null,
          selected_option_ids: selected,
          awarded_marks: ans && ans.awarded_marks != null ? Number(ans.awarded_marks) : null,
          auto_scored: !!(ans && ans.auto_scored),
        };
      }),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /assessments/:id/submission-files — student uploads their work ──────
// Same caps as the trainer's attachments (5 files x 25MB, any type) and the same
// S3 destination. Files can be uploaded before the student submits — the row is
// created on demand — so they can gather their work over several sittings.
router.post('/:id/submission-files', uploadFiles, async (req, res) => {
  try {
    const r = await requireRosteredStudent(req, req.params.id);
    if (r.error) return res.status(r.error.code).json({ error: r.error.message });
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
    // Refused for the same reason as /submit — otherwise a student could keep
    // pushing files at a closed assessment that they can never hand in.
    if (r.assessment.status === 'closed') {
      return res.status(400).json({ error: 'This assessment has been closed and is no longer accepting submissions.' });
    }
    if (!s3.isConfigured()) return res.status(503).json({ error: 'File storage (S3) is not configured, so your work cannot be saved.' });

    const row = await ensureSubmissionRow(r.assessment.id, r.studentId);
    if (row.score !== null && row.score !== undefined) {
      return res.status(400).json({ error: 'This submission has already been graded and can no longer be changed.' });
    }
    // The cap is on the submission as a whole, not on one upload request — otherwise
    // five files could be added five times over.
    const have = Number((await db.prepare('SELECT COUNT(*) c FROM submission_files WHERE submission_id=?').get(row.id)).c) || 0;
    if (have + files.length > ATTACH_MAX_FILES) {
      return res.status(400).json({ error: `You can attach at most ${ATTACH_MAX_FILES} files in total — ${have} already uploaded.` });
    }

    const saved = [];
    for (const f of files) {
      let stored;
      try { stored = await storeFile(f, 'submissions'); }
      catch (e) { return res.status(500).json({ error: 'File storage failed: ' + e.message }); }
      const srow = await db.prepare(
        `INSERT INTO submission_files (submission_id, file_name, file_url, file_key, content_type, size_bytes, uploaded_by)
         VALUES (?,?,?,?,?,?,?) RETURNING *`
      ).get(row.id, f.originalname, stored.file_url, stored.file_key, f.mimetype, f.size, req.user.id);
      saved.push({
        id: srow.id, submission_id: srow.submission_id, file_name: srow.file_name,
        content_type: srow.content_type, size_bytes: Number(srow.size_bytes) || 0,
        uploaded_at: srow.uploaded_at, uploaded_by_name: req.user.name || null,
      });
    }
    await db.prepare("UPDATE submissions SET updated_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(row.id);
    res.status(201).json({ submission_id: row.id, files: saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Who may read a student's submitted file: the student who uploaded it, and staff
// who can already see the assessment (so a trainer can mark it). Deliberately not
// other students — classmates' work is not shared.
async function canSeeSubmissionFile(user, sub, assessment) {
  if (!sub || !assessment) return false;
  if (user.role === 'student') {
    const info = await studentBatchIds(user.id);
    return !!info && Number(info.studentId) === Number(sub.student_id);
  }
  return await canEditAssessment(user, assessment);
}

// ── GET /assessments/submission-files/:fileId — stream one submitted file ────
// Registered before PUT/DELETE '/:id' below; a two-segment literal path cannot be
// confused with them. Opened via window.open, which cannot set an Authorization
// header, so the token may arrive as ?token= (middleware/auth.js accepts it).
router.get('/submission-files/:fileId', async (req, res) => {
  try {
    const f = await db.prepare('SELECT * FROM submission_files WHERE id=?').get(req.params.fileId);
    if (!f) return res.status(404).json({ error: 'File not found' });
    const sub = await db.prepare('SELECT * FROM submissions WHERE id=?').get(f.submission_id);
    const a = sub ? await db.prepare('SELECT * FROM assessments WHERE id=?').get(sub.assessment_id) : null;
    if (!(await canSeeSubmissionFile(req.user, sub, a))) return res.status(403).json({ error: 'You do not have access to this file' });
    if (!f.file_key) return res.status(404).json({ error: 'This attachment has no stored file' });
    const obj = await s3.getObject(f.file_key);
    res.setHeader('Content-Type', f.content_type || obj.contentType || 'application/octet-stream');
    if (obj.contentLength != null) res.setHeader('Content-Length', obj.contentLength);
    const safeName = (f.file_name || 'file').replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Disposition', 'inline; filename="' + safeName + '"');
    obj.body.pipe(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /assessments/submission-files/:fileId ─────────────────────────────
// The student may remove their own file up until it has been graded; after that
// the file is part of what the mark was given for. The S3 object is left in place,
// as with assessment attachments, so an accidental delete stays recoverable.
router.delete('/submission-files/:fileId', async (req, res) => {
  try {
    const f = await db.prepare('SELECT * FROM submission_files WHERE id=?').get(req.params.fileId);
    if (!f) return res.status(404).json({ error: 'File not found' });
    const sub = await db.prepare('SELECT * FROM submissions WHERE id=?').get(f.submission_id);
    const a = sub ? await db.prepare('SELECT * FROM assessments WHERE id=?').get(sub.assessment_id) : null;
    const isOwner = req.user.role === 'student'
      && (await studentBatchIds(req.user.id) || {}).studentId === Number(sub && sub.student_id);
    if (!isOwner && !(await canEditAssessment(req.user, a))) {
      return res.status(403).json({ error: 'You cannot remove this file' });
    }
    if (isOwner && sub.score !== null && sub.score !== undefined) {
      return res.status(400).json({ error: 'This submission has already been graded and can no longer be changed.' });
    }
    await db.prepare('DELETE FROM submission_files WHERE id=?').run(f.id);
    res.json({ deleted: true, id: Number(f.id) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /assessments/submissions/:id/files — staff read a student's work ─────
router.get('/submissions/:id/files', async (req, res) => {
  try {
    const sub = await db.prepare('SELECT * FROM submissions WHERE id=?').get(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Submission not found' });
    const a = await db.prepare('SELECT * FROM assessments WHERE id=?').get(sub.assessment_id);
    if (!(await canSeeSubmissionFile(req.user, sub, a))) return res.status(403).json({ error: 'You do not have access to this submission' });
    res.json({ submission: await shapeSubmission(sub) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/grading-queue', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    // `late` was already computed at submit time but only ever returned to the
    // student, so the trainer had no way to see it. Derived here rather than stored
    // so that moving an assessment's due date re-evaluates every submission against
    // the new date instead of leaving stale flags behind.
    let q = `SELECT sub.*, u.name as student_name, a.title as assessment_title,
      a.total_marks, a.due_date, b.name as batch_name,
      -- A quiz opens the per-question marking screen instead of the single-score
      -- box, so the queue has to say which kind of work each row is.
      a.type as assessment_type,
      (a.due_date IS NOT NULL AND substr(sub.submitted_at,1,10) > a.due_date) as late
      FROM submissions sub JOIN students s ON sub.student_id=s.id JOIN users u ON s.user_id=u.id
      JOIN assessments a ON sub.assessment_id=a.id JOIN batches b ON a.batch_id=b.id
      WHERE sub.score IS NULL AND sub.submitted_at IS NOT NULL`;
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      q += ' AND a.batch_id IN (' + inClause(scope ? scope.batchIds : []) + ')';
      // A trainer marks their own work. Without this the queue would offer up a
      // colleague's submissions to grade — the very thing the list now hides.
      q += trainerOwnSql('a', req.user.id);
    }
    // Oldest due date first: the work that has been waiting longest to be marked is
    // the work that is holding a student up. Submissions with no due date sort last
    // rather than jumping the queue on a NULL.
    q += ' ORDER BY a.due_date ASC NULLS LAST, sub.submitted_at ASC';
    const rows = await db.prepare(q).all();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/submissions/:id/grade', requireRole('admin', 'coordinator', 'trainer'), async (req, res) => {
  try {
    // `score` is reassigned below when a quiz is marked per question, so the total
    // sent in the grade email is the one actually stored.
    let { score, feedback } = req.body;
    const sub = await db.prepare('SELECT * FROM submissions WHERE id=?').get(req.params.id);
    if (!sub) return res.status(404).json({ error: 'Submission not found' });
    const assessment = await db.prepare('SELECT * FROM assessments WHERE id=?').get(sub.assessment_id);
    // A trainer may only mark work for their own batches — requireRole alone would let
    // any trainer grade any submission by id.
    if (!(await canEditAssessment(req.user, assessment))) {
      return res.status(403).json({ error: 'You cannot grade submissions for this batch' });
    }
    // A row with no submitted_at is a progress marker, not handed-in work.
    if (!sub.submitted_at) return res.status(400).json({ error: 'This student has not submitted anything yet' });

    // Quizzes are marked per question: the objective answers already carry their
    // auto-awarded marks, and the trainer only fills in the description ones. The
    // total is then the sum, so the headline score can never disagree with the marks
    // shown against each question.
    let finalScore = Number(score);
    const perQuestion = req.body.answer_marks;
    if (perQuestion && typeof perQuestion === 'object') {
      const answers = await db.prepare(`SELECT qa.*, q.marks AS max_marks FROM quiz_answers qa
        JOIN quiz_questions q ON q.id=qa.question_id WHERE qa.submission_id=?`).all(sub.id);
      for (const ans of answers) {
        if (!(String(ans.id) in perQuestion)) continue;
        const v = Number(perQuestion[String(ans.id)]);
        if (!Number.isFinite(v) || v < 0) return res.status(400).json({ error: 'Every mark must be zero or more' });
        if (v > Number(ans.max_marks)) return res.status(400).json({ error: `A question worth ${ans.max_marks} cannot be given ${v}` });
        await db.prepare('UPDATE quiz_answers SET awarded_marks=? WHERE id=?').run(v, ans.id);
      }
      const sum = await db.prepare('SELECT COALESCE(SUM(awarded_marks),0) s FROM quiz_answers WHERE submission_id=?').get(sub.id);
      finalScore = Number(sum.s) || 0;
    }

    const n = Number(finalScore);
    if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: 'Score must be zero or more' });
    if (n > assessment.total_marks) return res.status(400).json({ error: `Score cannot exceed the total of ${assessment.total_marks}` });
    const grade = computeGrade(n, assessment.total_marks);
    await db.prepare("UPDATE submissions SET score=?, grade=?, feedback=?, graded_by=?, graded_at=to_char(now(),'YYYY-MM-DD HH24:MI:SS') WHERE id=?").run(n, grade, feedback, req.user.id, req.params.id);
    score = n;
    const stuInfo = await db.prepare('SELECT u.name, u.email FROM students s JOIN users u ON s.user_id=u.id WHERE s.id=?').get(sub.student_id);
    // A quiz whose results are still withheld must not have its score emailed out —
    // the mail would carry the very number the release gate exists to hold back, and
    // an early recipient could work out the answer key for everyone still to sit it.
    // Assignments are unaffected: their marks are visible the moment they are given.
    const withheldQuiz = String(assessment.type || '').toLowerCase() === 'quiz' && !assessment.results_released;
    if (stuInfo && stuInfo.email && !withheldQuiz) {
      notify.notifyAssignmentGraded({ studentName: stuInfo.name, studentEmail: stuInfo.email, assessmentTitle: assessment.title, score, grade, feedback }).catch(() => {});
    }
    res.json({ message: 'Graded', grade });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /assessments/summary
router.get('/summary', async (req, res) => {
  try {
    const monthStr = monthIST();
    // Trainers only see numbers for their own batches
    let bf = '', ownBare = '', ownA = '';
    if (req.user.role === 'trainer') {
      const scope = await trainerScope(req.user.id);
      bf = ' (' + inClause(scope ? scope.batchIds : []) + ')';
      // The cards have to count exactly what the list shows. Leaving them batch-wide
      // would report a backlog built from colleagues' work the trainer cannot open —
      // a "3 pending" badge that never clears however much marking they do.
      ownBare = trainerOwnSql('', req.user.id);
      ownA = trainerOwnSql('a', req.user.id);
    }
    // No created_at on assessments — use due_date as month proxy
    const quizzesThisMonth = (await db.prepare(
      "SELECT COUNT(*) as cnt FROM assessments WHERE type='quiz' AND to_char(due_date::date,'YYYY-MM')=?" + (bf ? ' AND batch_id IN' + bf + ownBare : '')
    ).get(monthStr)).cnt;
    const subJoin = bf ? ' JOIN assessments a ON submissions.assessment_id=a.id AND a.batch_id IN' + bf + ownA : '';
    // Only rows that were actually handed in — a submissions row can now exist purely
    // to carry a student's progress marker.
    const totalSubs = (await db.prepare('SELECT COUNT(*) as cnt FROM submissions' + subJoin + ' WHERE submissions.submitted_at IS NOT NULL').get()).cnt;
    const gradedSubs = (await db.prepare('SELECT COUNT(*) as cnt FROM submissions' + subJoin + ' WHERE submissions.submitted_at IS NOT NULL AND score IS NOT NULL').get()).cnt;
    // This is the share of received work that has been marked — a grading rate. It is
    // reported under the historical `submission_rate` key so existing dashboard code
    // keeps working, with the accurate name alongside it.
    const gradingRate = totalSubs > 0 ? Math.round((gradedSubs / totalSubs) * 100) : 0;
    res.json({ quizzes_this_month: quizzesThisMonth, submission_rate: gradingRate, grading_rate: gradingRate, total_submissions: totalSubs, graded_submissions: gradedSubs });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;

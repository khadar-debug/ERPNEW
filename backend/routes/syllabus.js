const express = require('express');
const router = express.Router();
const multer = require('multer');
const { PDFParse } = require('pdf-parse');
const XLSX = require('xlsx');
const mammoth = require('mammoth');
const { db } = require('../database');
const { uploadBuffer } = require('../lib/s3');
const { generateModuleTopics, extractModulesFromText, generateCourseModules } = require('../lib/ai');
const { authenticate } = require('../middleware/auth');
const { requirePerm } = require('../middleware/perm');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Every syllabus route requires a valid session. These are internal
// curriculum-authoring endpoints (including AI generation, file uploads, and a
// destructive course delete) — previously the whole router was reachable
// anonymously over the internet. Authenticate first; write/destructive routes
// add a permission check below.
router.use(authenticate);

// Header names are matched case/punctuation-insensitively (e.g. "Session ID" -> "sessionid").
function normalizeHeaderKey(key) {
  return String(key || '').toLowerCase().replace(/[^a-z]/g, '');
}

// The Create-Syllabus spreadsheet/CSV template has EXACTLY three columns, in the
// order the sample download uses:  Session ID | Topic | Description
// The sheet is validated strictly against these headers so a mis-formatted file
// (an extra column, a renamed column, or a missing column) is rejected up front
// instead of being silently mis-parsed. Only these three columns are read.
const SESSION_TEMPLATE_COLUMNS = ['Session ID', 'Topic', 'Description'];

function validationError(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

function parseSpreadsheetModules(rows, courseName) {
  if (!Array.isArray(rows) || !rows.length) {
    throw validationError('The uploaded sheet is empty. Use a file with exactly these columns: Session ID, Topic, Description.');
  }

  // Real header names from the first data object. XLSX injects synthetic "__EMPTY"
  // keys for trailing empty cells — those aren't intentional columns, so drop them.
  const rawHeaders = Object.keys(rows[0]).filter((h) => {
    const s = String(h == null ? '' : h).trim();
    return s && !/^__EMPTY/i.test(s);
  });

  const expectedNorm = SESSION_TEMPLATE_COLUMNS.map(normalizeHeaderKey); // sessionid, topic, description
  const foundNorm = rawHeaders.map(normalizeHeaderKey);

  const missing = SESSION_TEMPLATE_COLUMNS.filter((_, i) => !foundNorm.includes(expectedNorm[i]));
  const extra = rawHeaders.filter((h) => !expectedNorm.includes(normalizeHeaderKey(h)));

  if (missing.length || extra.length) {
    let msg = 'Invalid template. The sheet must have exactly three columns: Session ID, Topic, Description.';
    if (missing.length) msg += ' Missing column(s): ' + missing.join(', ') + '.';
    if (extra.length) msg += ' Unexpected column(s): ' + extra.join(', ') + '.';
    msg += ' Please use the "Download sample template" file and do not add or remove columns.';
    throw validationError(msg);
  }

  // Map each expected column back to its actual header key so we read the right cells.
  const keyOf = (target) => rawHeaders.find((h) => normalizeHeaderKey(h) === target);
  const topicKey = keyOf('topic');
  const descKey = keyOf('description');

  // One row per session. Topic is required per row; Description is appended when present.
  const topics = [];
  for (const row of rows) {
    const t = String(row[topicKey] == null ? '' : row[topicKey]).trim();
    if (!t) continue; // skip blank rows
    const d = String(row[descKey] == null ? '' : row[descKey]).trim();
    topics.push(d ? `${t} — ${d}` : t);
  }
  if (!topics.length) {
    throw validationError('No sessions found. Add at least one row with a value in the Topic column.');
  }

  // No module-grouping column, so collapse all sessions into a single module named after the course.
  return [{
    title: String(courseName || '').trim() || 'Syllabus',
    no_of_sessions: topics.length,
    topics,
  }];
}

// GET /modules?course_id=X — list modules for a course
router.get('/modules', async (req, res) => {
  try {

    const { course_id } = req.query;

    // Try to query a syllabus_modules table; fall back gracefully if it doesn't exist
    let modules;
    try {
      const query = course_id
        ? `SELECT sm.*, c.name AS course_name FROM syllabus_modules sm LEFT JOIN courses c ON c.id = sm.course_id WHERE sm.course_id = ? ORDER BY sm.module_number, sm.id`
        : `SELECT sm.*, c.name AS course_name FROM syllabus_modules sm LEFT JOIN courses c ON c.id = sm.course_id ORDER BY sm.course_id, sm.module_number, sm.id`;
      modules = course_id
        ? await db.prepare(query).all(course_id)
        : await db.prepare(query).all();
    } catch (e) {
      // Table doesn't exist yet — return empty list so the frontend doesn't crash
      modules = [];
    }

    res.json(modules);
  } catch (err) {
    console.error('GET /syllabus/modules error:', err.message);
    res.status(500).json({ error: 'Failed to fetch modules' });
  }
});

// GET /modules/:id/topics — topics for a module
router.get('/modules/:id/topics', async (req, res) => {
  try {


    let topics;
    try {
      topics = await db.prepare(`
        SELECT * FROM syllabus_topics
        WHERE module_id = ?
        ORDER BY topic_number, id
      `).all(req.params.id);
    } catch (e) {
      topics = [];
    }

    res.json(topics);
  } catch (err) {
    console.error('GET /syllabus/modules/:id/topics error:', err.message);
    res.status(500).json({ error: 'Failed to fetch topics' });
  }
});

// PUT /topics/:id — update topic status (covered/pending) and/or edit its title
router.put('/topics/:id', requirePerm('manage_batches'), async (req, res) => {
  try {

    const { status, covered_date, title } = req.body;

    // Read the current topic first so we know the OLD title (needed to keep the
    // sessions' planned-topic text in sync when the title is edited) and its module.
    let before;
    try {
      before = await db.prepare('SELECT id, module_id, title FROM syllabus_topics WHERE id = ?').get(req.params.id);
    } catch (e) {
      return res.status(404).json({ error: 'Topic not found or table does not exist' });
    }
    if (!before) return res.status(404).json({ error: 'Topic not found' });

    let result;
    try {
      result = await db.prepare(`
        UPDATE syllabus_topics
        SET status = COALESCE(?, status), covered_date = COALESCE(?, covered_date), title = COALESCE(?, title)
        WHERE id = ?
      `).run(status || null, covered_date || null, title || null, req.params.id);
    } catch (e) {
      return res.status(404).json({ error: 'Topic not found or table does not exist' });
    }

    if (result.changes === 0) return res.status(404).json({ error: 'Topic not found' });

    // ── Keep sessions in sync ──────────────────────────────────────────────
    // When a topic's text is renamed, reflect it in the sessions that planned this
    // topic. Sessions store planned_topic as the topic text (one, or several joined
    // by " | "), so we swap the old title for the new one inside that field for every
    // session tied to this topic's module — across all batches of the course.
    let sessions_synced = 0;
    const newTitle = (title != null) ? String(title).trim() : '';
    const oldTitle = String(before.title || '').trim();
    if (newTitle && newTitle !== oldTitle && before.module_id != null) {
      try {
        const rows = await db.prepare('SELECT id, planned_topic FROM sessions WHERE module_id = ?').all(before.module_id);
        for (const s of rows) {
          if (!s.planned_topic) continue;
          const parts = String(s.planned_topic).split(' | ');
          let touched = false;
          const next = parts.map(p => { if (p === oldTitle) { touched = true; return newTitle; } return p; });
          if (touched) {
            await db.prepare('UPDATE sessions SET planned_topic = ? WHERE id = ?').run(next.join(' | '), s.id);
            sessions_synced++;
          }
        }
      } catch (e) {
        console.error('topic->session sync error:', e.message);
      }
    }

    res.json({ success: true, sessions_synced });
  } catch (err) {
    console.error('PUT /syllabus/topics/:id error:', err.message);
    res.status(500).json({ error: 'Failed to update topic' });
  }
});

// POST /drafts/:token/files — upload PDF(s) for a not-yet-saved module; stores in S3
// and extracts text so AI topic generation can use it as reference material.
router.post('/drafts/:token/files', requirePerm('manage_batches'), upload.array('files', 10), async (req, res) => {
  try {
    const { token } = req.params;
    if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No files uploaded' });

    const saved = [];
    for (const file of req.files) {
      const key = `syllabus/drafts/${token}/${Date.now()}-${file.originalname}`;
      const s3Url = await uploadBuffer(key, file.buffer, file.mimetype);

      let extractedText = '';
      if (file.mimetype === 'application/pdf') {
        let parser;
        try {
          parser = new PDFParse({ data: file.buffer });
          const parsed = await parser.getText();
          extractedText = parsed.text || '';
        } catch (e) {
          console.error('PDF parse error:', e.message);
        } finally {
          if (parser) await parser.destroy();
        }
      }

      const r = await db.prepare(`
        INSERT INTO syllabus_module_files (draft_token, file_name, s3_key, s3_url, extracted_text)
        VALUES (?, ?, ?, ?, ?)
      `).run(token, file.originalname, key, s3Url, extractedText || null);

      saved.push({ id: r.lastInsertRowid, file_name: file.originalname, s3_url: s3Url });
    }

    res.status(201).json(saved);
  } catch (err) {
    console.error('POST /syllabus/drafts/:token/files error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to upload files' });
  }
});

// POST /parse-template — read an uploaded syllabus template (Excel/CSV/Word/PDF) and
// extract module name + no. of sessions + topics (preview only, nothing persisted)
router.post('/parse-template', requirePerm('manage_batches'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const { originalname, buffer } = req.file;
    const courseName = req.body.course_name || '';
    const ext = (originalname.split('.').pop() || '').toLowerCase();

    let modules = [];
    if (ext === 'xlsx' || ext === 'xls') {
      const wb = XLSX.read(buffer, { type: 'buffer' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      modules = parseSpreadsheetModules(rows, courseName);
    } else if (ext === 'csv') {
      const wb = XLSX.read(buffer.toString('utf8'), { type: 'string' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      modules = parseSpreadsheetModules(rows, courseName);
    } else if (ext === 'docx') {
      const { value: rawText } = await mammoth.extractRawText({ buffer });
      modules = await extractModulesFromText({ rawText, courseName });
    } else if (ext === 'pdf') {
      let parser;
      let rawText = '';
      try {
        parser = new PDFParse({ data: buffer });
        const parsed = await parser.getText();
        rawText = parsed.text || '';
      } finally {
        if (parser) await parser.destroy();
      }
      modules = await extractModulesFromText({ rawText, courseName });
    } else {
      return res.status(400).json({
        error: `Unsupported file type ".${ext}". Upload an Excel (.xlsx/.xls), CSV, Word (.docx), or PDF file.`,
      });
    }

    modules = modules
      .filter((m) => m.title && String(m.title).trim())
      .map((m) => ({
        title: String(m.title).trim(),
        no_of_sessions: Number(m.no_of_sessions) || 0,
        topics: Array.isArray(m.topics) ? m.topics.filter(Boolean) : [],
      }));

    if (!modules.length) {
      return res.status(400).json({ error: 'No modules could be extracted from this file. Check the format and try again.' });
    }

    res.json({ modules });
  } catch (err) {
    console.error('POST /syllabus/parse-template error:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to parse template' });
  }
});

// POST /generate-topics — AI-generate session topics for a module (preview, not persisted)
router.post('/generate-topics', requirePerm('manage_batches'), async (req, res) => {
  try {
    const { course_name, module_title, no_of_sessions, hours_per_session, draft_token } = req.body;
    if (!module_title || !no_of_sessions) {
      return res.status(400).json({ error: 'module_title and no_of_sessions are required' });
    }

    let referenceText = '';
    if (draft_token) {
      const files = await db.prepare('SELECT extracted_text FROM syllabus_module_files WHERE draft_token = ?').all(draft_token);
      referenceText = files.map(f => f.extracted_text).filter(Boolean).join('\n\n');
    }

    const topics = await generateModuleTopics({
      courseName: course_name || '',
      moduleTitle: module_title,
      noOfSessions: Number(no_of_sessions),
      hoursPerSession: Number(hours_per_session) || 1,
      referenceText,
    });

    res.json({ topics });
  } catch (err) {
    console.error('POST /syllabus/generate-topics error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to generate topics' });
  }
});

// POST /generate — course-level AI generation. Proposes the whole syllabus for a course,
// either as modules (each with topics) or as a single flat list of topics (no modules).
// Grounds on any reference files uploaded under the given draft_token. Nothing is persisted.
router.post('/generate', requirePerm('manage_batches'), async (req, res) => {
  try {
    const { course_id, course_name, total_sessions, draft_token, flat } = req.body;

    let courseName = course_name || '';
    let totalSessions = Number(total_sessions) || 0;
    if (course_id) {
      const course = await db.prepare('SELECT * FROM courses WHERE id = ?').get(course_id);
      if (course) {
        if (!courseName) courseName = course.name || '';
        if (!totalSessions) totalSessions = Number(course.total_sessions) || 0;
      }
    }
    if (!courseName) return res.status(400).json({ error: 'A course is required to generate a syllabus' });

    let referenceText = '';
    if (draft_token) {
      const files = await db.prepare('SELECT extracted_text FROM syllabus_module_files WHERE draft_token = ?').all(draft_token);
      referenceText = files.map(f => f.extracted_text).filter(Boolean).join('\n\n');
    }

    const result = await generateCourseModules({
      courseName,
      totalSessions,
      referenceText,
      flat: !!flat,
    });

    res.json(result);
  } catch (err) {
    console.error('POST /syllabus/generate error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to generate syllabus' });
  }
});

// POST / — create a full syllabus (one or more modules) for a course
router.post('/', requirePerm('manage_batches'), async (req, res) => {
  try {
    const { course_id, modules, flat, topics: flatTopicsRaw } = req.body;
    if (!course_id) return res.status(400).json({ error: 'course_id is required' });

    // ── Flat mode: a syllabus with NO modules, just a list of session topics. ──
    // Stored as a single container row (is_flat = TRUE) so topics have a parent,
    // but the UI renders/edits it as a plain session list with no module grouping.
    if (flat) {
      const flatTopics = Array.isArray(flatTopicsRaw) ? flatTopicsRaw.map(t => String(t || '').trim()).filter(Boolean) : [];
      if (!flatTopics.length) return res.status(400).json({ error: 'At least one topic is required' });

      const course = await db.prepare('SELECT * FROM courses WHERE id = ?').get(course_id);
      if (!course) return res.status(404).json({ error: 'Course not found' });

      const existingFlat = await db.prepare('SELECT COALESCE(MAX(module_number), 0) as max_num FROM syllabus_modules WHERE course_id = ?').get(course_id);
      const flatModuleNumber = (Number(existingFlat.max_num) || 0) + 1;

      await db.exec('BEGIN');
      try {
        const containerTitle = (course.name || 'Session Plan');
        const modResult = await db.prepare(`
          INSERT INTO syllabus_modules (course_id, master_module_id, module_number, title, total_topics, no_of_sessions, hours_per_session, is_flat)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(course_id, null, flatModuleNumber, containerTitle, flatTopics.length, flatTopics.length, 1, true);
        const containerId = modResult.lastInsertRowid;
        for (let i = 0; i < flatTopics.length; i++) {
          await db.prepare(`INSERT INTO syllabus_topics (module_id, topic_number, title) VALUES (?, ?, ?)`).run(containerId, i + 1, flatTopics[i]);
        }
        await db.exec('COMMIT');
      } catch (e) {
        await db.exec('ROLLBACK');
        throw e;
      }

      return res.status(201).json({ course_id, flat: true, topics_count: flatTopics.length });
    }

    if (!Array.isArray(modules) || modules.length === 0) {
      return res.status(400).json({ error: 'At least one module is required' });
    }

    for (const m of modules) {
      if (!m.title || !m.title.trim()) return res.status(400).json({ error: 'Every module must have a name' });
      if (!m.no_of_sessions || Number(m.no_of_sessions) <= 0) return res.status(400).json({ error: `Module "${m.title}" must have a number of sessions` });
      if (!m.hours_per_session || Number(m.hours_per_session) <= 0) return res.status(400).json({ error: `Module "${m.title}" must have hours per session` });
    }

    const course = await db.prepare('SELECT * FROM courses WHERE id = ?').get(course_id);
    if (!course) return res.status(404).json({ error: 'Course not found' });

    const requiredHours = Number(course.total_sessions) || 0;
    const totalHours = modules.reduce((sum, m) => sum + Number(m.no_of_sessions) * Number(m.hours_per_session), 0);

    if (requiredHours && totalHours !== requiredHours) {
      return res.status(400).json({
        error: `Total planned hours (${totalHours}) do not match the course duration (${requiredHours} hrs). Adjust sessions/hours per module.`,
      });
    }

    const existing = await db.prepare('SELECT COALESCE(MAX(module_number), 0) as max_num FROM syllabus_modules WHERE course_id = ?').get(course_id);
    let moduleNumber = Number(existing.max_num) || 0;

    const createdModules = [];
    await db.exec('BEGIN');
    try {
      for (const m of modules) {
        moduleNumber += 1;
        const topics = Array.isArray(m.topics) ? m.topics.filter(Boolean) : [];
        const title = m.title.trim();

        // NOTE: Syllabus creation does NOT auto-create or link Settings → Modules
        // master modules. Syllabus modules are stored standalone (master_module_id
        // stays NULL) so nothing appears in Settings → Modules unless added there
        // explicitly.
        const master = null;

        const modResult = await db.prepare(`
          INSERT INTO syllabus_modules (course_id, master_module_id, module_number, title, total_topics, no_of_sessions, hours_per_session)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(course_id, master ? master.id : null, moduleNumber, title, topics.length, Number(m.no_of_sessions), Number(m.hours_per_session));

        const moduleId = modResult.lastInsertRowid;

        for (let i = 0; i < topics.length; i++) {
          await db.prepare(`
            INSERT INTO syllabus_topics (module_id, topic_number, title)
            VALUES (?, ?, ?)
          `).run(moduleId, i + 1, topics[i]);
        }

        if (m.draft_token) {
          await db.prepare('UPDATE syllabus_module_files SET module_id = ? WHERE draft_token = ?').run(moduleId, m.draft_token);
        }

        createdModules.push({ id: moduleId, module_number: moduleNumber, title: m.title.trim(), topics_count: topics.length });
      }
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    res.status(201).json({ course_id, modules: createdModules });
  } catch (err) {
    console.error('POST /syllabus error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to create syllabus' });
  }
});

// PUT /course/:courseId — REPLACE an existing syllabus for a course. Unlike DELETE,
// this is NOT blocked by mapped batches, because editing/replacing an existing
// syllabus is a legitimate operation (the Edit Syllabus flow re-opens the Create
// modal pre-populated, lets the user change modules/topics or upload a new template,
// and saves the whole thing back). Everything runs in ONE transaction: the old
// modules/topics/draft files for this course are cleared, then the new syllabus is
// inserted. Accepts the same body shape as POST / (flat mode or module mode).
router.put('/course/:courseId', requirePerm('manage_batches'), async (req, res) => {
  try {
    const courseId = req.params.courseId;
    if (!courseId) return res.status(400).json({ error: 'course_id is required' });

    const { modules, flat, topics: flatTopicsRaw } = req.body;

    const course = await db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId);
    if (!course) return res.status(404).json({ error: 'Course not found' });

    // Validate the incoming payload BEFORE clearing anything.
    let flatTopics = null;
    if (flat) {
      flatTopics = Array.isArray(flatTopicsRaw) ? flatTopicsRaw.map(t => String(t || '').trim()).filter(Boolean) : [];
      if (!flatTopics.length) return res.status(400).json({ error: 'At least one topic is required' });
    } else {
      if (!Array.isArray(modules) || modules.length === 0) {
        return res.status(400).json({ error: 'At least one module is required' });
      }
      for (const m of modules) {
        if (!m.title || !m.title.trim()) return res.status(400).json({ error: 'Every module must have a name' });
        if (!m.no_of_sessions || Number(m.no_of_sessions) <= 0) return res.status(400).json({ error: `Module "${m.title}" must have a number of sessions` });
        if (!m.hours_per_session || Number(m.hours_per_session) <= 0) return res.status(400).json({ error: `Module "${m.title}" must have hours per session` });
      }
      const requiredHours = Number(course.total_sessions) || 0;
      const totalHours = modules.reduce((sum, m) => sum + Number(m.no_of_sessions) * Number(m.hours_per_session), 0);
      if (requiredHours && totalHours !== requiredHours) {
        return res.status(400).json({
          error: `Total planned hours (${totalHours}) do not match the course duration (${requiredHours} hrs). Adjust sessions/hours per module.`,
        });
      }
    }

    // Update IN PLACE rather than delete-and-recreate. Sessions, batch_modules and
    // batch_module_trainers all point at syllabus_modules.id, so recreating modules
    // either fails on the sessions foreign key or (for the ON DELETE CASCADE tables)
    // silently wipes batch module/trainer assignments. Existing modules keep their id;
    // only genuinely new ones are inserted; only unused ones can be removed.
    const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const existing = await db.prepare('SELECT id, title, is_flat FROM syllabus_modules WHERE course_id = ? ORDER BY module_number, id').all(courseId);
    const claimed = new Set();

    // Replace a module's topics, carrying over progress (status/dates) for topics whose
    // title is unchanged so "covered" history survives an edit.
    const replaceTopics = async (moduleId, titles) => {
      const old = await db.prepare('SELECT title, planned_date, covered_date, covered_by, status FROM syllabus_topics WHERE module_id = ? ORDER BY topic_number, id').all(moduleId);
      const oldByTitle = new Map();
      for (const o of old) { const k = norm(o.title); if (!oldByTitle.has(k)) oldByTitle.set(k, []); oldByTitle.get(k).push(o); }
      await db.prepare('DELETE FROM syllabus_topics WHERE module_id = ?').run(moduleId);
      for (let i = 0; i < titles.length; i++) {
        const hit = (oldByTitle.get(norm(titles[i])) || []).shift();
        await db.prepare('INSERT INTO syllabus_topics (module_id, topic_number, title, planned_date, covered_date, covered_by, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(moduleId, i + 1, titles[i], hit ? hit.planned_date : null, hit ? hit.covered_date : null, hit ? hit.covered_by : null, hit ? hit.status : 'pending');
      }
    };

    await db.exec('BEGIN');
    try {
      if (flat) {
        const containerTitle = (course.name || 'Session Plan');
        const target = existing.find(e => e.is_flat) || (existing.length === 1 ? existing[0] : null);
        let containerId;
        if (target) {
          containerId = target.id;
          claimed.add(containerId);
          await db.prepare('UPDATE syllabus_modules SET module_number = 1, title = ?, total_topics = ?, no_of_sessions = ?, hours_per_session = 1, is_flat = TRUE WHERE id = ?')
            .run(containerTitle, flatTopics.length, flatTopics.length, containerId);
        } else {
          const modResult = await db.prepare(`
            INSERT INTO syllabus_modules (course_id, master_module_id, module_number, title, total_topics, no_of_sessions, hours_per_session, is_flat)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(courseId, null, 1, containerTitle, flatTopics.length, flatTopics.length, 1, true);
          containerId = modResult.lastInsertRowid;
        }
        await replaceTopics(containerId, flatTopics);
      } else {
        let moduleNumber = 0;
        for (const m of modules) {
          moduleNumber += 1;
          const topics = (Array.isArray(m.topics) ? m.topics : []).map(t => String(t || '').trim()).filter(Boolean);
          const title = m.title.trim();
          // Match by id first, then by name (covers a re-uploaded template that carries no ids).
          let match = m.id ? existing.find(e => String(e.id) === String(m.id) && !claimed.has(e.id)) : null;
          if (!match) match = existing.find(e => !claimed.has(e.id) && !e.is_flat && norm(e.title) === norm(title));
          let moduleId;
          if (match) {
            moduleId = match.id;
            claimed.add(moduleId);
            await db.prepare('UPDATE syllabus_modules SET module_number = ?, title = ?, total_topics = ?, no_of_sessions = ?, hours_per_session = ?, is_flat = FALSE WHERE id = ?')
              .run(moduleNumber, title, topics.length, Number(m.no_of_sessions), Number(m.hours_per_session), moduleId);
          } else {
            const modResult = await db.prepare(`
              INSERT INTO syllabus_modules (course_id, master_module_id, module_number, title, total_topics, no_of_sessions, hours_per_session)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(courseId, null, moduleNumber, title, topics.length, Number(m.no_of_sessions), Number(m.hours_per_session));
            moduleId = modResult.lastInsertRowid;
          }
          await replaceTopics(moduleId, topics);
          if (m.draft_token) {
            await db.prepare('UPDATE syllabus_module_files SET module_id = ? WHERE draft_token = ?').run(moduleId, m.draft_token);
          }
        }
      }

      // Modules that were dropped from the syllabus. Refuse to remove one that sessions
      // or batches still use; otherwise delete it with its topics and files.
      for (const e of existing) {
        if (claimed.has(e.id)) continue;
        const sess = Number((await db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE module_id = ?').get(e.id)).c) || 0;
        const bats = Number((await db.prepare('SELECT COUNT(*) AS c FROM batch_modules WHERE module_id = ?').get(e.id)).c) || 0;
        if (sess > 0 || bats > 0) {
          const err = new Error(`Module "${e.title}" can't be removed from the syllabus because it is already used by ${bats} batch(es) / ${sess} session(s). Keep it in the syllabus.`);
          err.status = 409;
          throw err;
        }
        await db.prepare('DELETE FROM syllabus_topics WHERE module_id = ?').run(e.id);
        try { await db.prepare('DELETE FROM syllabus_module_files WHERE module_id = ?').run(e.id); } catch (er) {}
        await db.prepare('DELETE FROM syllabus_modules WHERE id = ?').run(e.id);
      }

      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    res.json({ replaced: true, course_id: courseId, flat: !!flat });
  } catch (err) {
    console.error('PUT /syllabus/course/:courseId error:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Failed to update syllabus' });
  }
});

// DELETE /course/:courseId — remove an entire syllabus (all its modules, topics and
// draft files) for a course. Guarded: refuses if the course has any batches, so a
// syllabus that is already mapped to/used by a batch cannot be deleted by accident.
// Does NOT touch Settings → Modules master modules.
router.delete('/course/:courseId', requirePerm('delete_batches'), async (req, res) => {
  try {
    const courseId = req.params.courseId;
    if (!courseId) return res.status(400).json({ error: 'course_id is required' });

    const batchCount = Number((await db.prepare('SELECT COUNT(*) AS c FROM batches WHERE course_id = ?').get(courseId)).c) || 0;
    if (batchCount > 0) {
      return res.status(409).json({ error: `This syllabus can't be deleted because the course has ${batchCount} batch(es) mapped to it. Remove or reassign those batches first.` });
    }

    const modIds = (await db.prepare('SELECT id FROM syllabus_modules WHERE course_id = ?').all(courseId)).map(r => r.id);
    if (!modIds.length) return res.status(404).json({ error: 'No syllabus found for this course' });

    await db.exec('BEGIN');
    try {
      for (const id of modIds) {
        await db.prepare('DELETE FROM syllabus_topics WHERE module_id = ?').run(id);
        try { await db.prepare('DELETE FROM syllabus_module_files WHERE module_id = ?').run(id); } catch (e) {}
      }
      await db.prepare('DELETE FROM syllabus_modules WHERE course_id = ?').run(courseId);
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    res.json({ deleted: true, course_id: courseId, modules_deleted: modIds.length });
  } catch (err) {
    console.error('DELETE /syllabus/course/:courseId error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to delete syllabus' });
  }
});

module.exports = router;

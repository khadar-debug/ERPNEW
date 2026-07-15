const express = require('express');
const router = express.Router();
const multer = require('multer');
const { PDFParse } = require('pdf-parse');
const XLSX = require('xlsx');
const mammoth = require('mammoth');
const { db } = require('../database');
const { uploadBuffer } = require('../lib/s3');
const { generateModuleTopics, extractModulesFromText } = require('../lib/ai');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Header names are matched fuzzily (case/punctuation-insensitive) since staff-prepared
// templates vary in exact wording (e.g. "Module Name" vs "Module", "No. of Sessions" vs "Sessions").
function normalizeHeaderKey(key) {
  return String(key || '').toLowerCase().replace(/[^a-z]/g, '');
}

function parseSpreadsheetModules(rows, courseName) {
  if (!Array.isArray(rows) || !rows.length) return [];

  // Detect the sheet shape from its column headers.
  //  - MODULE-WISE: one row per module (columns: Module Name, No. of Sessions, Topics)
  //  - SESSION-WISE: one row per session (columns: Session ID, Topic, Description)
  let hasModuleCol = false, hasTopicCol = false;
  for (const key of Object.keys(rows[0])) {
    const nk = normalizeHeaderKey(key);
    if (nk.includes('module') || nk.includes('title') || (nk.includes('name') && !nk.includes('session'))) hasModuleCol = true;
    if (nk.includes('topic') || nk.includes('cover')) hasTopicCol = true;
  }

  // SESSION-WISE: each row is one session/topic with an optional description.
  // There's no module-grouping column, so collapse all rows into a single module
  // titled after the course. Description (when present) is appended to the topic.
  if (hasTopicCol && !hasModuleCol) {
    const topics = [];
    for (const row of rows) {
      let topic, description;
      for (const [key, value] of Object.entries(row)) {
        const nk = normalizeHeaderKey(key);
        if (nk.includes('topic') || nk.includes('cover')) topic = value;
        else if (nk.includes('desc')) description = value;
      }
      const t = String(topic == null ? '' : topic).trim();
      if (!t) continue;
      const d = String(description == null ? '' : description).trim();
      topics.push(d ? `${t} — ${d}` : t);
    }
    if (!topics.length) return [];
    return [{
      title: String(courseName || '').trim() || 'Syllabus',
      no_of_sessions: topics.length,
      topics,
    }];
  }

  // MODULE-WISE (original behaviour): one row per module.
  const modules = [];
  for (const row of rows) {
    let title, sessions, topicsRaw;
    for (const [key, value] of Object.entries(row)) {
      const nk = normalizeHeaderKey(key);
      if (nk.includes('module') || nk.includes('name') || nk.includes('title')) title = value;
      else if (nk.includes('session')) sessions = value;
      else if (nk.includes('topic')) topicsRaw = value;
    }
    if (!title || String(title).trim() === '') continue;
    const topics = topicsRaw
      ? String(topicsRaw).split(/[\n,;|]/).map((t) => t.trim()).filter(Boolean)
      : [];
    modules.push({ title: String(title).trim(), no_of_sessions: Number(sessions) || 0, topics });
  }
  return modules;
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
router.put('/topics/:id', async (req, res) => {
  try {

    const { status, covered_date, title } = req.body;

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
    res.json({ success: true });
  } catch (err) {
    console.error('PUT /syllabus/topics/:id error:', err.message);
    res.status(500).json({ error: 'Failed to update topic' });
  }
});

// POST /drafts/:token/files — upload PDF(s) for a not-yet-saved module; stores in S3
// and extracts text so AI topic generation can use it as reference material.
router.post('/drafts/:token/files', upload.array('files', 10), async (req, res) => {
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
router.post('/parse-template', upload.single('file'), async (req, res) => {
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
    res.status(500).json({ error: err.message || 'Failed to parse template' });
  }
});

// POST /generate-topics — AI-generate session topics for a module (preview, not persisted)
router.post('/generate-topics', async (req, res) => {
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

// POST / — create a full syllabus (one or more modules) for a course
router.post('/', async (req, res) => {
  try {
    const { course_id, modules } = req.body;
    if (!course_id) return res.status(400).json({ error: 'course_id is required' });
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

        // Auto-sync with the Settings → Modules master list: match by name
        // (case-insensitive), create if missing, and keep course_modules in sync.
        let master = await db.prepare('SELECT id FROM modules WHERE LOWER(name)=LOWER(?)').get(title);
        if (!master) {
          const moduleHours = Number(m.no_of_sessions) * Number(m.hours_per_session);
          await db.prepare('INSERT INTO modules (name, hours) VALUES (?,?) ON CONFLICT (name) DO NOTHING').run(title, moduleHours || null);
          master = await db.prepare('SELECT id FROM modules WHERE LOWER(name)=LOWER(?)').get(title);
        }
        if (master) {
          await db.prepare('INSERT INTO course_modules (course_id, module_id) VALUES (?,?) ON CONFLICT (course_id, module_id) DO NOTHING').run(course_id, master.id);
        }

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

module.exports = router;

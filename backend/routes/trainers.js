const express = require('express');
const router = express.Router();
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { checkFieldEdits } = require('../middleware/perm');
const { todayIST } = require('../lib/ist');
router.use(authenticate);

function validate(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) { res.status(400).json({ error: errors.array()[0].msg }); return false; }
  return true;
}

// GET / — list all trainers with expertise, batches, session count
router.get('/', async (req, res) => {
  try {
    const trainers = await db.prepare(`
      SELECT t.id, t.user_id, t.expertise, t.phone, t.center_id, t.rating,
             t.trainer_code, t.shift,
             u.name, u.email, c.name AS center_name,
             COUNT(DISTINCT b.id) AS batch_count,
             COUNT(DISTINCT s.id) AS sessions_done,
             CASE WHEN COUNT(DISTINCT b.id) = 0 THEN 'available' ELSE 'active' END AS status,
             COALESCE(
               json_agg(DISTINCT jsonb_build_object('id', m.id, 'name', m.name)) FILTER (WHERE m.id IS NOT NULL),
               '[]'
             ) AS modules
      FROM trainers t
      JOIN users u ON t.user_id = u.id
      LEFT JOIN centers c ON c.id = t.center_id
      LEFT JOIN batches b ON b.status = 'active'
        AND (b.trainer_id = t.id OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id = b.id AND bmt.trainer_id = t.id))
      LEFT JOIN sessions s ON s.batch_id = b.id AND s.status = 'completed' AND s.trainer_id = t.id
      LEFT JOIN trainer_modules tm ON tm.trainer_id = t.id
      LEFT JOIN modules m ON m.id = tm.module_id
      GROUP BY t.id, u.name, u.email, c.name
      ORDER BY u.name
    `).all();
    // Attach active batch names for each trainer
    const result = [];
    for (const t of trainers) {
      const batches = await db.prepare(
        `SELECT b.id, b.name, b.mode, b.center_id, c.name AS course_name, ct.name AS center_name
         FROM batches b
         LEFT JOIN courses c ON c.id = b.course_id
         LEFT JOIN centers ct ON ct.id = b.center_id
         WHERE (b.trainer_id=? OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id=b.id AND bmt.trainer_id=?))
           AND b.status='active' ORDER BY b.name`
      ).all(t.id, t.id);
      result.push({ ...t, batches });
    }
    res.json(result);
  } catch (err) {
    console.error('GET /trainers error:', err.message);
    res.status(500).json({ error: 'Failed to fetch trainers' });
  }
});

// GET /availability — all trainers with load/occupancy for coordinator view
router.get('/availability', async (req, res) => {
  try {
    const trainers = await db.prepare(`
      SELECT t.id AS trainer_id, u.id AS user_id, u.name, u.email, t.shift,
        COUNT(DISTINCT b.id) AS batch_count,
        COALESCE(SUM(DISTINCT b.hours_per_day), 0) AS hours_committed,
        COUNT(DISTINCT s2.id) AS total_students,
        COUNT(DISTINCT sess.id) AS sessions_this_week,
        c.name AS center_name
      FROM trainers t
      JOIN users u ON t.user_id = u.id
      LEFT JOIN centers c ON c.id = t.center_id
      LEFT JOIN batches b ON b.status = 'active'
        AND (b.trainer_id = t.id OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id = b.id AND bmt.trainer_id = t.id))
        -- A trainer stops being committed to a batch once the batch is past its end date,
        -- or once every session that is theirs has been taught. On a parallel batch each
        -- module finishes at a different time, so waiting for the whole batch to be marked
        -- completed left a trainer looking booked for weeks after their module ended.
        -- Both tests also require that nothing of theirs is still scheduled: sessions can
        -- run past a stale end_date, and freeing a trainer who still has classes would
        -- invite a double-booking.
        -- The EXISTS guard matters: a batch whose sessions have not been generated yet has
        -- no rows to inspect, and must still count as a commitment.
        AND NOT (b.end_date IS NOT NULL AND b.end_date < to_char(CURRENT_DATE,'YYYY-MM-DD')
                 AND NOT EXISTS (SELECT 1 FROM sessions sz WHERE sz.batch_id = b.id AND sz.trainer_id = t.id
                                   AND sz.status NOT IN ('completed','cancelled','suspended')
                                   AND sz.date >= to_char(CURRENT_DATE,'YYYY-MM-DD')))
        AND NOT (
          EXISTS (SELECT 1 FROM sessions sx WHERE sx.batch_id = b.id AND sx.trainer_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM sessions sy WHERE sy.batch_id = b.id AND sy.trainer_id = t.id
                            AND sy.status NOT IN ('completed','cancelled','suspended'))
        )
      LEFT JOIN students s2 ON s2.batch_id = b.id AND s2.status = 'active'
      LEFT JOIN sessions sess ON sess.trainer_id = t.id
        AND sess.date BETWEEN to_char(CURRENT_DATE,'YYYY-MM-DD') AND to_char(CURRENT_DATE + INTERVAL '7 days','YYYY-MM-DD')
      GROUP BY t.id, u.id, u.name, u.email, c.name ORDER BY u.name
    `).all();

    const SHIFT_HOURS = 9;
    const result = [];
    for (const t of trainers) {
      // Include batches where the trainer is module-assigned; prefer the trainer's
      // own daily slot (from batch_module_trainers) over the batch-wide one.
      const batches = await db.prepare(`
        SELECT b.id, b.name, b.mode, COALESCE(bt.slot, b.time_slot) AS time_slot,
          b.hours_per_day, b.start_date, b.end_date,
          c.name AS course_name, ct.name AS center_name,
          COUNT(DISTINCT s.id) AS student_count,
          (bt.batch_id IS NOT NULL) AS module_assigned
        FROM batches b
        LEFT JOIN courses c ON c.id = b.course_id
        LEFT JOIN centers ct ON ct.id = b.center_id
        LEFT JOIN students s ON s.batch_id = b.id
        -- The trainer's CURRENT daily slot: only modules still being taught count.
        -- A module whose sessions are all done (completed/cancelled/suspended) is
        -- history, and letting its slot win via MIN showed a trainer at their old
        -- time next to the colleague who really holds it now. A module with no
        -- sessions yet is still a live assignment and keeps counting.
        LEFT JOIN (SELECT bmt.batch_id, MIN(bmt.time_slot) AS slot FROM batch_module_trainers bmt
          WHERE bmt.trainer_id = ?
            AND NOT (
              EXISTS (SELECT 1 FROM sessions s1 WHERE s1.batch_id = bmt.batch_id AND s1.module_id = bmt.module_id)
              AND NOT EXISTS (SELECT 1 FROM sessions s2 WHERE s2.batch_id = bmt.batch_id AND s2.module_id = bmt.module_id
                                AND s2.status NOT IN ('completed','cancelled','suspended'))
            )
          GROUP BY bmt.batch_id) bt ON bt.batch_id = b.id
        WHERE (b.trainer_id = ? OR bt.batch_id IS NOT NULL) AND b.status = 'active'
          -- Same "still committed" test as the load query above, so the listed batches
          -- always agree with the batch count and the hours bar. Keep question marks out
          -- of these comments: the db adapter treats every one of them as a bind
          -- placeholder, which silently renumbers the real parameters.
          AND NOT (b.end_date IS NOT NULL AND b.end_date < to_char(CURRENT_DATE,'YYYY-MM-DD')
                 AND NOT EXISTS (SELECT 1 FROM sessions sz WHERE sz.batch_id = b.id AND sz.trainer_id = ?
                                   AND sz.status NOT IN ('completed','cancelled','suspended')
                                   AND sz.date >= to_char(CURRENT_DATE,'YYYY-MM-DD')))
          AND NOT (
            EXISTS (SELECT 1 FROM sessions sx WHERE sx.batch_id = b.id AND sx.trainer_id = ?)
            AND NOT EXISTS (SELECT 1 FROM sessions sy WHERE sy.batch_id = b.id AND sy.trainer_id = ?
                              AND sy.status NOT IN ('completed','cancelled','suspended'))
          )
        GROUP BY b.id, c.name, ct.name, bt.slot, bt.batch_id
      `).all(t.trainer_id, t.trainer_id, t.trainer_id, t.trainer_id, t.trainer_id);

      // Committed hours = the trainer's own slot duration per batch when module-assigned,
      // otherwise the batch's hours_per_day.
      const slotHours = (slot) => {
        if (!slot || !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(slot)) return null;
        const [s, e] = slot.split('-');
        const [sh, sm] = s.split(':').map(Number), [eh, em] = e.split(':').map(Number);
        const h = ((eh * 60 + em) - (sh * 60 + sm)) / 60;
        return h > 0 ? h : null;
      };
      t.hours_committed = batches.reduce((sum, b) => {
        const h = b.module_assigned ? (slotHours(b.time_slot) ?? Number(b.hours_per_day) ?? 0) : (Number(b.hours_per_day) || 0);
        return sum + (h || 0);
      }, 0);

      const leaveToday = await db.prepare(`
        SELECT COUNT(*) as cnt FROM leaves
        WHERE applicant_id = ? AND applicant_type = 'trainer' AND status = 'approved'
          AND start_date <= to_char(CURRENT_DATE,'YYYY-MM-DD') AND end_date >= to_char(CURRENT_DATE,'YYYY-MM-DD')
      `).get(t.trainer_id);
      const on_leave_today = (leaveToday.cnt > 0);

      const committed = Number(t.hours_committed) || 0;
      let availability, hours_remaining;

      if (t.shift) {
        // Shift-based: 9-hour capacity
        hours_remaining = Math.max(0, SHIFT_HOURS - committed);
        if (committed === 0)          availability = 'available';
        else if (committed < 4.5)     availability = 'available';
        else if (committed < 7.5)     availability = 'busy';
        else                          availability = 'overloaded';
      } else {
        // No shift set - fall back to batch count
        hours_remaining = null;
        if (t.batch_count >= 4)       availability = 'overloaded';
        else if (t.batch_count >= 2)  availability = 'busy';
        else                          availability = 'available';
      }

      result.push({ ...t, batches, availability, hours_committed: committed, hours_remaining, shift_hours: t.shift ? SHIFT_HOURS : null, on_leave_today });
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id/schedule — upcoming sessions for a trainer (next 14 days)
router.get('/:id/schedule', async (req, res) => {
  try {
    const trainer = await db.prepare(`
      SELECT t.id, u.name, u.email FROM trainers t JOIN users u ON t.user_id=u.id WHERE t.id=?
    `).get(req.params.id);
    if (!trainer) return res.status(404).json({ error: 'Trainer not found' });

    const sessions = await db.prepare(`
      SELECT sess.*, b.name AS batch_name, b.mode, b.room, b.meet_link, c.name AS course_name,
        COUNT(DISTINCT a.id) AS present_count,
        COUNT(DISTINCT s.id) AS total_students
      FROM sessions sess
      JOIN batches b ON b.id = sess.batch_id
      LEFT JOIN courses c ON c.id = b.course_id
      LEFT JOIN attendance a ON a.session_id = sess.id AND a.status = 'present'
      LEFT JOIN students s ON s.batch_id = b.id AND s.status = 'active'
      WHERE sess.trainer_id = ? AND sess.date >= to_char(CURRENT_DATE,'YYYY-MM-DD') AND sess.date <= to_char(CURRENT_DATE + INTERVAL '14 days','YYYY-MM-DD')
      GROUP BY sess.id, b.name, b.mode, b.room, b.meet_link, c.name
      ORDER BY sess.date, sess.start_time
    `).all(req.params.id);

    const grouped = {};
    sessions.forEach(s => {
      if (!grouped[s.date]) grouped[s.date] = [];
      grouped[s.date].push(s);
    });

    res.json({ trainer, schedule: grouped });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /me — the logged-in trainer's own record + the course ids they are related to
// (courses named in their expertise + courses of batches they teach). MUST be before /:id.
router.get('/me', async (req, res) => {
  try {
    const t = await db.prepare('SELECT t.*, u.name, u.email FROM trainers t JOIN users u ON t.user_id=u.id WHERE t.user_id=?').get(req.user.id);
    if (!t) return res.status(404).json({ error: 'No trainer record found for your account' });
    const courseIds = new Set();
    // Courses matching expertise names (comma-separated)
    const names = (t.expertise || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (names.length) {
      const all = await db.prepare('SELECT id, name FROM courses').all();
      all.forEach(c => { if (names.includes((c.name || '').trim().toLowerCase())) courseIds.add(Number(c.id)); });
    }
    // Courses of batches they teach (batch-level or module-level)
    const bc = await db.prepare(`SELECT DISTINCT b.course_id FROM batches b
      WHERE b.course_id IS NOT NULL AND (b.trainer_id=? OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id=b.id AND bmt.trainer_id=?))`).all(t.id, t.id);
    bc.forEach(r => courseIds.add(Number(r.course_id)));
    res.json({ ...t, course_ids: [...courseIds] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /my-dashboard — trainer's personal dashboard (MUST be before /:id)
router.get('/my-dashboard', async (req, res) => {
  try {
    const trainer = await db.prepare('SELECT t.id, t.user_id, u.name FROM trainers t JOIN users u ON t.user_id=u.id WHERE t.user_id=?').get(req.user.id);
    if (!trainer) return res.status(404).json({ error: 'No trainer record found for your account' });

    const today = todayIST();

    // Today's sessions for this trainer
    const todaySessions = await db.prepare(`
      SELECT s.*, b.name as batch_name, b.mode, b.room, b.meet_link as batch_meet,
        (SELECT COUNT(*) FROM students WHERE batch_id=b.id AND status='active') as student_count
      FROM sessions s LEFT JOIN batches b ON s.batch_id=b.id
      WHERE s.trainer_id=? AND s.date=? ORDER BY s.start_time
    `).all(trainer.id, today);

    // Active batches with attendance %
    const rawBatches = await db.prepare(`
      SELECT b.id, b.name, b.mode, b.time_slot, b.meet_link, b.room,
        (SELECT COUNT(*) FROM students WHERE batch_id=b.id AND status='active') as student_count,
        (SELECT COUNT(*) FROM sessions WHERE batch_id=b.id) as session_count
      FROM batches b WHERE b.trainer_id=? AND b.status='active' ORDER BY b.name
    `).all(trainer.id);

    const batches = [];
    for (const b of rawBatches) {
      const students = await db.prepare("SELECT id FROM students WHERE batch_id=? AND status='active'").all(b.id);
      let totalPresent = 0, totalPossible = 0;
      for (const s of students) {
        totalPresent += (await db.prepare("SELECT COUNT(*) as c FROM attendance WHERE student_id=? AND status='present'").get(s.id)).c;
        totalPossible += b.session_count;
      }
      const att_pct = totalPossible > 0 ? Math.round((totalPresent / totalPossible) * 100) : 0;
      batches.push({ ...b, att_pct });
    }

    // Grading queue — ungraded submissions in trainer's batches
    const gradingQueue = await db.prepare(`
      SELECT sub.id, sub.submitted_at, u.name as student_name,
        a.title as assessment_title, b.name as batch_name
      FROM submissions sub
      JOIN students st ON sub.student_id=st.id JOIN users u ON st.user_id=u.id
      JOIN assessments a ON sub.assessment_id=a.id
      JOIN batches b ON a.batch_id=b.id
      WHERE sub.score IS NULL AND b.trainer_id=?
      ORDER BY sub.submitted_at ASC LIMIT 20
    `).all(trainer.id);

    // Syllabus coverage per batch
    const syllabus = [];
    for (const b of rawBatches) {
      const covered = (await db.prepare("SELECT COUNT(*) as c FROM sessions WHERE batch_id=? AND topic_covered IS NOT NULL AND topic_covered!=''").get(b.id)).c;
      syllabus.push({ batch_id: b.id, batch_name: b.name, sessions_done: b.session_count, sessions_covered: covered });
    }

    // Leave summary for this trainer
    const year = String(new Date().getFullYear());
    const myLeaves = await db.prepare(`SELECT leave_type, status FROM leaves WHERE applicant_id=? AND to_char(start_date::date,'YYYY')=? AND status IN ('approved','pending')`).all(req.user.id, year);
    const leaveSummary = {
      casual_used: myLeaves.filter(l => l.leave_type === 'casual' && l.status === 'approved').length,
      medical_used: myLeaves.filter(l => l.leave_type === 'medical' && l.status === 'approved').length,
      pending_count: myLeaves.filter(l => l.status === 'pending').length,
      casual_total: 12, medical_total: 6
    };

    res.json({ trainer, today_sessions: todaySessions, batches, grading_queue: gradingQueue, syllabus, leave_summary: leaveSummary });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id — single trainer with their batches (id = trainers.id)
router.get('/:id', async (req, res) => {
  try {
    const trainer = await db.prepare(`
      SELECT t.id, u.id as user_id, u.name, u.email,
             t.phone, t.expertise, t.center_id, t.trainer_code, t.rating, t.shift,
             c.name AS center_name
      FROM trainers t
      JOIN users u ON t.user_id = u.id
      LEFT JOIN centers c ON c.id = t.center_id
      WHERE t.id = ?
    `).get(req.params.id);

    if (!trainer) return res.status(404).json({ error: 'Trainer not found' });

    trainer.modules = await db.prepare(
      'SELECT m.id, m.name FROM trainer_modules tm JOIN modules m ON m.id=tm.module_id WHERE tm.trainer_id=? ORDER BY m.name'
    ).all(req.params.id);

    // Batches where this trainer is either the batch-level default trainer OR
    // assigned to one of the batch's modules (Module Assignments).
    const batches = await db.prepare(`
      SELECT b.id, b.name, c.name AS course_name, b.status,
             COUNT(DISTINCT s.id) AS student_count
      FROM batches b
      LEFT JOIN students s ON s.batch_id = b.id
      LEFT JOIN courses c ON c.id = b.course_id
      WHERE b.trainer_id = ?
         OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id = b.id AND bmt.trainer_id = ?)
      GROUP BY b.id, c.name
      ORDER BY b.name
    `).all(req.params.id, req.params.id);

    res.json({ ...trainer, batches });
  } catch (err) {
    console.error('GET /trainers/:id error:', err.message);
    res.status(500).json({ error: 'Failed to fetch trainer' });
  }
});

router.post('/',
  requireRole('admin', 'coordinator'),
  body('name').trim().notEmpty().withMessage('Name is required'),
  // gmail_remove_dots/gmail_remove_subaddress OFF to match auth.js: with them ON we
  // stored a rewritten address ("a.b@gmail.com" -> "ab@gmail.com"), which the trainer
  // could then never use to log in, since the login route does not strip dots.
  body('email').isEmail().normalizeEmail({ gmail_remove_dots: false, gmail_remove_subaddress: false })
    .withMessage('Valid email required'),
  body('phone').optional().isMobilePhone().withMessage('Invalid phone'),
  async (req, res) => {
  if (!validate(req, res)) return;
  try {
    const bcrypt = require('bcryptjs');
    const { name, email, phone, expertise, center_id, shift, module_ids } = req.body;
    const existing = await db.prepare('SELECT id FROM users WHERE email=?').get(email);
    if (existing) return res.status(409).json({ error: 'Email already registered' });
    const hash = bcrypt.hashSync('Trainer@123', 10);
    // Auto-generate codes: TRN + YYMMDD + count for the trainer, USR + ... for the user.
    const userCode = await require('../codegen').resolveCode({ table: 'users', prefix: name, provided: req.body.user_code, fromName: true });
    const userRow = await db.prepare("INSERT INTO users (name,email,password_hash,role,user_code) VALUES (?,?,?,'trainer',?)").run(name, email, hash, userCode);
    const trainerCode = await require('../codegen').resolveCode({ table: 'trainers', prefix: name, provided: req.body.trainer_code, fromName: true });
    const trainerRow = await db.prepare('INSERT INTO trainers (user_id,expertise,phone,center_id,shift,trainer_code) VALUES (?,?,?,?,?,?)').run(userRow.lastInsertRowid, expertise||null, phone||null, center_id||null, shift||null, trainerCode);
    if (Array.isArray(module_ids) && module_ids.length) {
      const insMod = db.prepare('INSERT INTO trainer_modules (trainer_id, module_id) VALUES (?,?)');
      for (const moduleId of module_ids) await insMod.run(trainerRow.lastInsertRowid, moduleId);
    }
    // Welcome email with credentials — fire-and-forget, never blocks creation.
    // sendWelcomeCredentials skips itself when SMTP isn't configured.
    try {
      const notif = require('../notifications');
      const { resolveBaseUrl } = require('../lib/base-url');
      const loginUrl = resolveBaseUrl(req);
      notif.sendWelcomeCredentials({ to: email, name, role: 'Trainer', password: 'Trainer@123', loginUrl });
    } catch (e) { /* non-fatal */ }
    res.status(201).json({ id: trainerRow.lastInsertRowid, trainer_code: trainerCode, message: 'Trainer created. Default password: Trainer@123' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// PUT /:id — update trainer details
router.put('/:id', async (req, res) => {
  try {
    const { name, email, expertise, phone, center_id, shift, module_ids } = req.body;
    const existing = await db.prepare(`SELECT t.id, t.user_id, t.expertise, t.phone, t.center_id, t.shift, u.name, u.email
      FROM trainers t JOIN users u ON t.user_id=u.id WHERE t.id=?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Trainer not found' });
    // Field-level Edit vs Update: filling a blank field needs "Update Trainers",
    // changing a field that already has a value needs "Edit Trainers" (admins pass).
    const _fp = await checkFieldEdits(req.user.role, { edit: 'edit_trainers', update: 'update_trainers' }, existing,
      { name, email, expertise, phone, center_id, shift });
    if (!_fp.ok) return res.status(403).json({ error: _fp.error });
    // Check email uniqueness if changing email
    if (email) {
      const emailConflict = await db.prepare('SELECT id FROM users WHERE email=? AND id!=?').get(email, existing.user_id);
      if (emailConflict) return res.status(409).json({ error: 'Email already registered' });
    }
    await db.prepare('UPDATE users SET name=COALESCE(?,name), email=COALESCE(?,email) WHERE id=?')
      .run(name||null, email||null, existing.user_id);
    await db.prepare('UPDATE trainers SET expertise=COALESCE(?,expertise), phone=COALESCE(?,phone), center_id=COALESCE(?,center_id), shift=? WHERE id=?')
      .run(expertise||null, phone||null, center_id||null, shift||null, existing.id);
    if (Array.isArray(module_ids)) {
      await db.prepare('DELETE FROM trainer_modules WHERE trainer_id=?').run(existing.id);
      const insMod = db.prepare('INSERT INTO trainer_modules (trainer_id, module_id) VALUES (?,?)');
      for (const moduleId of module_ids) await insMod.run(existing.id, moduleId);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update trainer: ' + err.message });
  }
});

// DELETE /:id - remove trainer, unassign from batches/sessions, delete user account
router.delete('/:id', requireRole('admin', 'coordinator'), async (req, res) => {
  try {
    const trainer = await db.prepare('SELECT t.id, t.user_id FROM trainers t WHERE t.id=?').get(req.params.id);
    if (!trainer) return res.status(404).json({ error: 'Trainer not found' });
    await db.prepare('UPDATE batches SET trainer_id=NULL WHERE trainer_id=?').run(trainer.id);
    await db.prepare('UPDATE sessions SET trainer_id=NULL WHERE trainer_id=?').run(trainer.id);
    await db.prepare('DELETE FROM trainers WHERE id=?').run(trainer.id);
    await db.prepare('DELETE FROM users WHERE id=?').run(trainer.user_id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete trainer: ' + err.message });
  }
});

module.exports = router;

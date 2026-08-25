const express = require('express');
const { body, validationResult } = require('express-validator');
const { db } = require('../database');
const { authenticate, requireRole } = require('../middleware/auth');
const { requirePerm, checkFieldEdits } = require('../middleware/perm');
const googleMeet = require('../lib/googleMeet');
const { centerScopeIds } = require('../middleware/center-scope');
const { inClause } = require('../middleware/trainer-scope');
const { resolveCode } = require('../codegen');
const { getRoleSettings, createApprovalRequest } = require('../middleware/role-settings');
const { todayIST } = require('../lib/ist');
const router = express.Router();

// days_per_week -> which JS getDay() weekdays a batch runs on
const DOW_MAP = { 1:[1], 2:[1,4], 3:[1,3,5], 4:[1,2,4,5], 5:[1,2,3,4,5] };
const RRULE_DAY_CODES = ['SU','MO','TU','WE','TH','FR','SA'];

function slotsOverlap(slot1, slot2) {
  if (!slot1 || !slot2) return true;
  const [s1, e1] = slot1.split('-');
  const [s2, e2] = slot2.split('-');
  return !(e1 <= s2 || e2 <= s1);
}

// Public holidays (all years) for a centre's state, used to skip non-working
// days when scheduling. Returns an array of 'YYYY-MM-DD' strings.
async function loadHolidaysForCenter(centerId) {
  try {
    if (centerId) {
      const centre = await db.prepare('SELECT state FROM centers WHERE id=?').get(centerId);
      if (centre && centre.state) {
        return (await db.prepare('SELECT date FROM holidays WHERE state=?').all(centre.state)).map(r => r.date);
      }
    }
  } catch (e) {}
  return [];
}

// Step forward from startDateStr, counting only working days (per daysPerWeek)
// and skipping public holidays, until `totalSessions` days are counted. Returns
// the date of that last session as 'YYYY-MM-DD'. All math is done in UTC so the
// result is stable regardless of the server's local timezone.
function computeBatchEndDate(startDateStr, totalSessions, daysPerWeek, holidays) {
  if (!startDateStr || !totalSessions || totalSessions <= 0) return null;
  const targetDows = DOW_MAP[Math.min(Math.max(parseInt(daysPerWeek) || 5, 1), 5)] || [1, 2, 3, 4, 5];
  const holidaySet = new Set(holidays || []);
  let d = new Date(String(startDateStr).slice(0, 10) + 'T00:00:00Z');
  if (isNaN(d.getTime())) return null;
  let count = 0, safety = 3000;
  while (count < totalSessions && safety-- > 0) {
    const dow = d.getUTCDay();
    const ds = d.toISOString().slice(0, 10);
    if (targetDows.includes(dow) && !holidaySet.has(ds)) count++;
    if (count < totalSessions) d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

// Sanitise a client-supplied list of module ids into a clean array of positive ints.
function normalizeModuleIds(moduleIds) {
  if (!Array.isArray(moduleIds)) return null; // null = "not provided, leave as-is"
  const ids = [...new Set(moduleIds.map(n => parseInt(n)).filter(n => Number.isInteger(n) && n > 0))];
  return ids;
}

// Replace the set of syllabus modules a batch covers. An empty list clears the
// scoping, which means the batch covers the whole course again.
async function saveBatchModules(batchId, moduleIds) {
  await db.prepare('DELETE FROM batch_modules WHERE batch_id=?').run(batchId);
  for (const mid of moduleIds) {
    await db.prepare('INSERT INTO batch_modules (batch_id, module_id) VALUES (?,?) ON CONFLICT (batch_id, module_id) DO NOTHING').run(batchId, mid);
  }
}

// Number of class-days (sessions) for a set of syllabus modules. Each module's
// no_of_sessions is 1hr of content, so we sum their hours and divide by the
// batch's hours/day — matching how the whole-course count is derived. Used so a
// single-module batch is sized to just that module, not the whole course.
async function sessionsForModules(moduleIds, hoursPerDay) {
  if (!moduleIds || !moduleIds.length) return 0;
  let totalHours = 0;
  for (const mid of moduleIds) {
    const m = await db.prepare('SELECT no_of_sessions FROM syllabus_modules WHERE id=?').get(mid);
    if (m && m.no_of_sessions) totalHours += Number(m.no_of_sessions) || 0;
  }
  const hpd = Number(hoursPerDay) > 0 ? Number(hoursPerDay) : 1;
  return Math.ceil(totalHours / hpd);
}

// All (period, slot) engagements for a trainer: batches where they are the default
// trainer, plus per-module assignments (which may carry their own daily slot).
async function getTrainerEngagements(db, trainerId, excludeBatchId) {
  const ex = excludeBatchId || -1;
  const asDefault = await db.prepare(
    `SELECT id, name, start_date, end_date, time_slot FROM batches
     WHERE trainer_id=? AND status!='cancelled' AND id!=?`).all(trainerId, ex);
  const asModule = await db.prepare(
    `SELECT b.id, b.name, b.start_date, b.end_date, COALESCE(bmt.time_slot, b.time_slot) AS time_slot
     FROM batch_module_trainers bmt JOIN batches b ON b.id=bmt.batch_id
     WHERE bmt.trainer_id=? AND b.status!='cancelled' AND b.id!=?`).all(trainerId, ex);
  return [...asDefault, ...asModule];
}

async function checkTrainerConflictDB(db, trainerId, startDate, endDate, timeSlot, excludeId) {
  if (!trainerId || !startDate) return null;
  const effectiveEnd = endDate || '9999-12-31';
  const rows = await getTrainerEngagements(db, trainerId, excludeId);
  for (const b of rows) {
    if (!b.start_date) continue;
    if (b.start_date > effectiveEnd) continue;
    if ((b.end_date || '9999-12-31') < startDate) continue;
    if (slotsOverlap(timeSlot, b.time_slot)) return b;
  }
  return null;
}

router.use(authenticate);

function validate(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) { res.status(400).json({ error: errors.array()[0].msg }); return false; }
  return true;
}

router.get('/', async (req, res) => {
  try {
    let rows;
    if (req.user.role === 'trainer') {
      const trainer = await db.prepare('SELECT id FROM trainers WHERE user_id=?').get(req.user.id);
      // trainer_name: batch-level trainer, else the module-assigned trainers' names
      rows = trainer ? await db.prepare(`SELECT b.*, c.name as course_name,
        (SELECT string_agg(DISTINCT tn.name, ', ') FROM (
            SELECT u3.name FROM trainers t3 JOIN users u3 ON t3.user_id=u3.id WHERE t3.id=b.trainer_id
            UNION
            SELECT u2.name FROM batch_module_trainers bmt2 JOIN trainers t2 ON bmt2.trainer_id=t2.id
              JOIN users u2 ON t2.user_id=u2.id WHERE bmt2.batch_id=b.id
          ) tn) as trainer_name,
        ctr.name as center_name
        FROM batches b LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN trainers t ON b.trainer_id=t.id
        LEFT JOIN users u ON t.user_id=u.id LEFT JOIN centers ctr ON b.center_id=ctr.id
        WHERE b.trainer_id=? OR EXISTS (SELECT 1 FROM batch_module_trainers bmt WHERE bmt.batch_id=b.id AND bmt.trainer_id=?)`).all(trainer.id, trainer.id) : [];
    } else {
      const centerIds = await centerScopeIds(req.user);
      const centerFilter = centerIds ? ' WHERE b.center_id IN (' + inClause(centerIds) + ')' : '';
      rows = await db.prepare(`SELECT b.*, c.name as course_name,
        (SELECT string_agg(DISTINCT tn.name, ', ') FROM (
            SELECT u3.name FROM trainers t3 JOIN users u3 ON t3.user_id=u3.id WHERE t3.id=b.trainer_id
            UNION
            SELECT u2.name FROM batch_module_trainers bmt2 JOIN trainers t2 ON bmt2.trainer_id=t2.id
              JOIN users u2 ON t2.user_id=u2.id WHERE bmt2.batch_id=b.id
          ) tn) as trainer_name,
        ctr.name as center_name
        FROM batches b LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN trainers t ON b.trainer_id=t.id
        LEFT JOIN users u ON t.user_id=u.id LEFT JOIN centers ctr ON b.center_id=ctr.id${centerFilter} ORDER BY b.id`).all();
    }
    const result = [];
    for (const b of rows) {
      const studentCount = (await db.prepare('SELECT COUNT(*) as cnt FROM students WHERE batch_id=?').get(b.id)).cnt;
      const sessionsDone = (await db.prepare("SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=? AND status='completed'").get(b.id)).cnt;
      // Suspended rows are kept as records but are not live classes — counting them
      // would inflate the batch's session count after a suspend/postpone.
      const sessionsCount = (await db.prepare("SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=? AND status<>'suspended'").get(b.id)).cnt;
      const completionPct = b.total_sessions > 0 ? Math.round((sessionsDone / b.total_sessions) * 100) : 0;
      result.push({ ...b, student_count: studentCount, sessions_done: sessionsDone, sessions_count: sessionsCount, completion_pct: completionPct });
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/:id', async (req, res) => {
  try {
    const b = await db.prepare(`SELECT b.*, c.name as course_name, u.name as trainer_name, ctr.name as center_name FROM batches b
      LEFT JOIN courses c ON b.course_id=c.id LEFT JOIN trainers t ON b.trainer_id=t.id
      LEFT JOIN users u ON t.user_id=u.id LEFT JOIN centers ctr ON b.center_id=ctr.id WHERE b.id=?`).get(req.params.id);
    if (!b) return res.status(404).json({ error: 'Batch not found' });
    const students = await db.prepare('SELECT s.*, u.name FROM students s JOIN users u ON s.user_id=u.id WHERE s.batch_id=?').all(b.id);
    const sessions = await db.prepare('SELECT * FROM sessions WHERE batch_id=? ORDER BY date DESC LIMIT 10').all(b.id);
    const moduleTrainers = await db.prepare(`SELECT bmt.trainer_id, bmt.module_id, bmt.time_slot, bmt.room, bmt.mode, sm.title AS module_title, u.name AS trainer_name
      FROM batch_module_trainers bmt
      JOIN syllabus_modules sm ON sm.id = bmt.module_id
      JOIN trainers t ON t.id = bmt.trainer_id
      JOIN users u ON u.id = t.user_id
      WHERE bmt.batch_id=?`).all(b.id);
    const coveredModuleIds = (await db.prepare('SELECT module_id FROM batch_modules WHERE batch_id=?').all(b.id)).map(r => r.module_id);
    res.json({ ...b, students, sessions, module_trainers: moduleTrainers, covered_module_ids: coveredModuleIds });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id/modules — the syllabus modules this batch actually teaches, in
// syllabus order. No batch_modules rows means the batch was never scoped, which
// is how "covers the whole course" is stored, so fall back to every module of
// the course rather than returning an empty list.
router.get('/:id/modules', async (req, res) => {
  try {
    const batch = await db.prepare('SELECT id, course_id FROM batches WHERE id=?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const scoped = await db.prepare(`SELECT sm.id, sm.title, sm.no_of_sessions
      FROM batch_modules bm JOIN syllabus_modules sm ON sm.id=bm.module_id
      WHERE bm.batch_id=? ORDER BY sm.module_number, sm.id`).all(batch.id);
    if (scoped.length) return res.json(scoped);
    const all = await db.prepare('SELECT id, title, no_of_sessions FROM syllabus_modules WHERE course_id=? ORDER BY module_number, id').all(batch.course_id);
    res.json(all);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id/module-trainers — per-module trainer overrides for this batch
router.get('/:id/module-trainers', async (req, res) => {
  try {
    const rows = await db.prepare(`SELECT bmt.trainer_id, bmt.module_id, bmt.time_slot, bmt.room, bmt.mode, sm.title AS module_title, u.name AS trainer_name
      FROM batch_module_trainers bmt
      JOIN syllabus_modules sm ON sm.id = bmt.module_id
      JOIN trainers t ON t.id = bmt.trainer_id
      JOIN users u ON u.id = t.user_id
      WHERE bmt.batch_id=?`).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/module-trainers — replace this batch's per-module trainer overrides
// Body: { assignments: [{ trainer_id, module_ids: [1,2,3], time_slot: '10:00-13:00' }, ...] }
// time_slot is each trainer's own daily slot for their modules (optional in sequential
// mode — falls back to the batch slot; required per row in parallel mode).
router.post('/:id/module-trainers', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batch = await db.prepare('SELECT id, course_id, start_date, end_date, time_slot, schedule_mode FROM batches WHERE id=?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const assignments = Array.isArray(req.body.assignments) ? req.body.assignments : [];
    const scheduleMode = req.body.schedule_mode || batch.schedule_mode || 'sequential';

    const courseModules = await db.prepare('SELECT id, master_module_id, title FROM syllabus_modules WHERE course_id=?').all(batch.course_id);
    const courseModuleById = {};
    for (const m of courseModules) courseModuleById[m.id] = m;
    const seenModuleIds = new Set();
    const flatRows = [];
    const slotRows = []; // one per assignment row, for overlap checks
    for (const a of assignments) {
      if (!a.trainer_id) continue;
      const moduleIds = Array.isArray(a.module_ids) ? a.module_ids : [];
      const timeSlot = (typeof a.time_slot === 'string' && a.time_slot.trim()) ? a.time_slot.trim() : null;
      if (timeSlot && !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(timeSlot)) {
        return res.status(400).json({ error: `Invalid time slot "${timeSlot}". Use HH:MM-HH:MM (e.g. 10:00-13:00).` });
      }
      if (timeSlot) {
        const [s, e] = timeSlot.split('-');
        if (e <= s) return res.status(400).json({ error: `Time slot "${timeSlot}" must end after it starts.` });
      }
      const room = (typeof a.room === 'string' && a.room.trim()) ? a.room.trim() : null;
      const rowMode = ['offline', 'online', 'hybrid'].includes(a.mode) ? a.mode : null;
      if (moduleIds.length) slotRows.push({ trainer_id: a.trainer_id, time_slot: timeSlot });
      for (const moduleId of moduleIds) {
        if (!courseModuleById[moduleId]) {
          return res.status(400).json({ error: `Module ${moduleId} does not belong to this batch's course` });
        }
        if (seenModuleIds.has(moduleId)) {
          return res.status(400).json({ error: 'Each module can only be assigned to one trainer per batch' });
        }
        seenModuleIds.add(moduleId);
        flatRows.push({ trainer_id: a.trainer_id, module_id: moduleId, time_slot: timeSlot, room, mode: rowMode });
      }
    }

    if (scheduleMode === 'parallel' && slotRows.length > 1) {
      // In parallel mode all trainers teach every day, so each row needs its own slot
      // and the slots must not clash — students can't attend two classes at once.
      for (const r of slotRows) {
        if (!r.time_slot) return res.status(400).json({ error: 'In parallel mode every trainer needs their own time slot.' });
      }
      for (let i = 0; i < slotRows.length; i++) {
        for (let j = i + 1; j < slotRows.length; j++) {
          if (slotsOverlap(slotRows[i].time_slot, slotRows[j].time_slot)) {
            return res.status(400).json({ error: `Time slots ${slotRows[i].time_slot} and ${slotRows[j].time_slot} overlap — parallel modules must run at different times.` });
          }
        }
      }
    }

    // Cross-batch conflicts: each trainer must be free during their slot (or the
    // batch slot if they have no slot of their own) for this batch's whole period.
    const checkedTrainers = new Set();
    for (const r of slotRows) {
      const key = r.trainer_id + '|' + (r.time_slot || '');
      if (checkedTrainers.has(key)) continue;
      checkedTrainers.add(key);
      const conflict = await checkTrainerConflictDB(db, r.trainer_id, batch.start_date, batch.end_date, r.time_slot || batch.time_slot || null, parseInt(req.params.id));
      if (conflict) {
        const t = await db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(r.trainer_id);
        const si = conflict.time_slot ? ' (' + conflict.time_slot + ')' : '';
        return res.status(409).json({ error: `${t ? t.name : 'Trainer #' + r.trainer_id} is already engaged in "${conflict.name}" during this period${si}.` });
      }
    }

    // Strict qualification check: a trainer may only be assigned modules they are
    // qualified for (Settings → Trainers → Modules, matched via the master modules list).
    for (const row of flatRows) {
      const sm = courseModuleById[row.module_id];
      if (!sm.master_module_id) continue; // legacy syllabus module not yet linked to the master list
      const ok = await db.prepare('SELECT 1 AS ok FROM trainer_modules WHERE trainer_id=? AND module_id=?').get(row.trainer_id, sm.master_module_id);
      if (!ok) {
        const t = await db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(row.trainer_id);
        return res.status(400).json({ error: `${t ? t.name : 'Trainer #' + row.trainer_id} is not qualified for module "${sm.title}". Add it to their modules under Trainers first.` });
      }
    }

    // Snapshot the previous module→trainer mapping so that after saving we can
    // hand over remaining sessions when a module's trainer was replaced.
    const oldRows = await db.prepare('SELECT module_id, trainer_id FROM batch_module_trainers WHERE batch_id=?').all(req.params.id);
    const oldTrainerByModule = {};
    for (const r of oldRows) oldTrainerByModule[r.module_id] = r.trainer_id;

    let sessionsMoved = 0;
    await db.exec('BEGIN');
    try {
      await db.prepare('DELETE FROM batch_module_trainers WHERE batch_id=?').run(req.params.id);
      const ins = db.prepare('INSERT INTO batch_module_trainers (batch_id, trainer_id, module_id, time_slot, room, mode) VALUES (?,?,?,?,?,?)');
      for (const row of flatRows) await ins.run(req.params.id, row.trainer_id, row.module_id, row.time_slot, row.room, row.mode);
      if (req.body.schedule_mode === 'sequential' || req.body.schedule_mode === 'parallel') {
        await db.prepare('UPDATE batches SET schedule_mode=? WHERE id=?').run(req.body.schedule_mode, req.params.id);
      }
      // Mid-batch faculty change: when a module's trainer was replaced, move only
      // that module's NOT-YET-CONDUCTED (status='scheduled') sessions from the old
      // trainer to the new one. Completed sessions keep the trainer who taught
      // them, and sessions manually given to a substitute are left alone.
      for (const row of flatRows) {
        const oldT = oldTrainerByModule[row.module_id];
        if (oldT && Number(oldT) !== Number(row.trainer_id)) {
          const r = await db.prepare("UPDATE sessions SET trainer_id=? WHERE batch_id=? AND module_id=? AND status='scheduled' AND trainer_id=?")
            .run(row.trainer_id, req.params.id, row.module_id, oldT);
          sessionsMoved += (r && r.changes) || 0;
        }
        // A module that previously had NO trainer leaves its sessions unassigned
        // (trainer_id NULL). Now that it has one, that trainer claims those
        // orphaned upcoming sessions so they stop showing without a trainer.
        const r2 = await db.prepare("UPDATE sessions SET trainer_id=? WHERE batch_id=? AND module_id=? AND status='scheduled' AND trainer_id IS NULL")
          .run(row.trainer_id, req.params.id, row.module_id);
        sessionsMoved += (r2 && r2.changes) || 0;
      }
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    res.json({ message: 'Module-trainer assignments saved', count: flatRows.length, sessions_moved: sessionsMoved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /batches/:id/transfer-sessions ──────────────────────────────────────
// Mid-batch faculty change (e.g. Prashanthi → Masood on AF-2026-006): moves the
// batch's REMAINING (status='scheduled') sessions to another trainer, so the new
// trainer sees them on their schedule and can mark attendance from here on.
// Completed sessions keep their original trainer — history stays intact — and
// the batch ID never changes. Optional from_trainer_id limits the move to one
// trainer's sessions (multi-trainer batches transfer one trainer at a time);
// from_trainer_id='none' targets sessions with no trainer assigned.
// Gated on "Edit Batches" (manage_batches) — the same permission that allows
// changing the batch's trainers in the first place.
router.post('/:id/transfer-sessions', requirePerm('manage_batches'), async (req, res) => {
  try {
    const { to_trainer_id, from_trainer_id } = req.body || {};
    if (!to_trainer_id) return res.status(400).json({ error: 'to_trainer_id is required' });
    const batch = await db.prepare('SELECT id, name FROM batches WHERE id=?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const t = await db.prepare('SELECT t.id, u.name FROM trainers t LEFT JOIN users u ON t.user_id=u.id WHERE t.id=?').get(to_trainer_id);
    if (!t) return res.status(404).json({ error: 'Trainer not found' });
    let q = "UPDATE sessions SET trainer_id=? WHERE batch_id=? AND status='scheduled' AND trainer_id IS DISTINCT FROM ?";
    const params = [to_trainer_id, req.params.id, to_trainer_id];
    if (from_trainer_id === 'none') { q += ' AND trainer_id IS NULL'; }
    else if (from_trainer_id) { q += ' AND trainer_id=?'; params.push(from_trainer_id); }
    const r = await db.prepare(q).run(...params);
    const n = (r && r.changes) || 0;
    res.json({ transferred: n, trainer_name: t.name || ('trainer #' + to_trainer_id),
      message: n + ' remaining session' + (n === 1 ? '' : 's') + ' transferred to ' + (t.name || 'the selected trainer') });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/',
  // Creating a batch is governed by the matrix's "Add Batches" checkbox
  // (create_batches), not "Edit Batches" — so unticking Add actually blocks
  // the API, matching what admins see in Settings -> User Roles.
  requirePerm('create_batches'),
  body('name').trim().notEmpty().withMessage('Batch name is required'),
  body('course_id').notEmpty().withMessage('course_id is required'),
  body('start_date').isISO8601().withMessage('Valid start_date required (YYYY-MM-DD)'),
  body('mode').optional().isIn(['offline','online','hybrid']).withMessage('mode must be offline, online, or hybrid'),
  body('total_sessions').optional().isInt({ min: 1 }).withMessage('total_sessions must be a positive integer'),
  async (req, res) => {
  if (!validate(req, res)) return;
  try {
    const { name, course_id, mode, room, meet_link, start_date, end_date, trainer_id, center_id, total_sessions, time_slot, hours_per_day, days_per_week, schedule_mode } = req.body;
    if (trainer_id) {
      const conflict = await checkTrainerConflictDB(db, trainer_id, start_date, end_date, time_slot || null, null);
      if (conflict) {
        const si = conflict.time_slot ? ' (' + conflict.time_slot + ')' : '';
        return res.status(409).json({ error: 'Trainer already assigned to "' + conflict.name + '" during this period' + si });
      }
    }
    const finalCode = await resolveCode({ table: 'batches', prefix: name, provided: req.body.batch_code || req.body.code, fromName: true });

    // If the batch is scoped to specific modules, size it to just those modules'
    // sessions (not the whole course), so a single-module batch schedules correctly.
    const coverIds = normalizeModuleIds(req.body.module_ids);
    let effSessions = total_sessions;
    if (coverIds && coverIds.length) {
      const scoped = await sessionsForModules(coverIds, hours_per_day || 3);
      if (scoped > 0) effSessions = scoped;
    }

    // Always derive the end date on the server from start date + session count,
    // skipping weekends and the centre's public holidays. Falls back to whatever
    // the client sent only if we can't compute one (e.g. no session count yet).
    const holidays = await loadHolidaysForCenter(center_id);
    const computedEnd = computeBatchEndDate(start_date, effSessions, days_per_week || 5, holidays);
    const finalEnd = computedEnd || end_date || null;
    const r = await db.prepare('INSERT INTO batches (name,course_id,mode,room,meet_link,start_date,end_date,trainer_id,center_id,total_sessions,time_slot,hours_per_day,days_per_week,schedule_mode,batch_code) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(name, course_id, mode||'offline', room||null, meet_link||null, start_date, finalEnd, trainer_id||null, center_id||null, effSessions||0, time_slot||null, hours_per_day||3, days_per_week||5, schedule_mode === 'parallel' ? 'parallel' : 'sequential', finalCode);
    if (coverIds) await saveBatchModules(r.lastInsertRowid, coverIds);
    res.status(201).json({ id: r.lastInsertRowid, batch_code: finalCode, message: 'Batch created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Per-field Edit vs Update enforcement (same model as Students/Leads/Trainers):
// changing a value that already exists needs "Edit Batches" (manage_batches);
// filling a field that was blank needs "Update Batches" (update_batches).
// Unchanged fields need no permission, so the blanket requirePerm guard is gone.
router.put('/:id', async (req, res) => {
  try {
    const { name, status, trainer_id, center_id, room, meet_link, start_date, end_date, time_slot, hours_per_day, days_per_week, total_sessions, schedule_mode, mode } = req.body;
    const current = await db.prepare('SELECT * FROM batches WHERE id=?').get(req.params.id);
    if (!current) return res.status(404).json({ error: 'Batch not found' });
    const _fp = await checkFieldEdits(req.user.role, { edit: 'manage_batches', update: 'update_batches' }, current,
      { name, status, trainer_id, center_id, room, meet_link, start_date, end_date, time_slot, hours_per_day, days_per_week, total_sessions, schedule_mode, mode });
    if (!_fp.ok) return res.status(403).json({ error: _fp.error });

    // Effective values after this edit (new value if supplied, else existing).
    const effStart = start_date || current.start_date;
    const effCenter = (center_id !== undefined && center_id !== null) ? center_id : current.center_id;
    const effDpw = days_per_week || current.days_per_week || 5;
    let effSessions = total_sessions || current.total_sessions || 0;

    // If the batch is scoped to specific modules, size it to just those modules'
    // sessions so a single-module batch schedules for the right length.
    const coverIds = normalizeModuleIds(req.body.module_ids);
    let sessionsToStore = total_sessions || null; // param for COALESCE(?, total_sessions)
    if (coverIds && coverIds.length) {
      const scoped = await sessionsForModules(coverIds, hours_per_day || current.hours_per_day || 3);
      if (scoped > 0) { effSessions = scoped; sessionsToStore = scoped; }
    }

    if (trainer_id || time_slot !== undefined) {
      const conflict = await checkTrainerConflictDB(db, trainer_id || current.trainer_id,
        effStart, end_date || current.end_date,
        time_slot !== undefined ? (time_slot || null) : current.time_slot,
        parseInt(req.params.id));
      if (conflict) {
        const si = conflict.time_slot ? ' (' + conflict.time_slot + ')' : '';
        return res.status(409).json({ error: 'Trainer already assigned to "' + conflict.name + '" during this period' + si });
      }
    }

    // Recompute the end date so it always reflects the start date, session count,
    // weekly schedule, and the centre's public holidays — regardless of what the
    // client sent. Falls back to the client value only if we can't compute one.
    const holidays = await loadHolidaysForCenter(effCenter);
    const computedEnd = computeBatchEndDate(effStart, effSessions, effDpw, holidays);
    const finalEnd = computedEnd || end_date || null;

    await db.prepare('UPDATE batches SET name=COALESCE(?,name), status=COALESCE(?,status), trainer_id=COALESCE(?,trainer_id), center_id=COALESCE(?,center_id), room=COALESCE(?,room), meet_link=COALESCE(?,meet_link), start_date=COALESCE(?,start_date), end_date=COALESCE(?,end_date), time_slot=COALESCE(?,time_slot), hours_per_day=COALESCE(?,hours_per_day), days_per_week=COALESCE(?,days_per_week), total_sessions=COALESCE(?,total_sessions), schedule_mode=COALESCE(?,schedule_mode), mode=COALESCE(?,mode) WHERE id=?').run(name||null, status||null, trainer_id||null, center_id||null, room||null, meet_link||null, start_date||null, finalEnd, time_slot||null, hours_per_day||null, days_per_week||null, sessionsToStore, (schedule_mode === 'parallel' || schedule_mode === 'sequential') ? schedule_mode : null, ['offline','online','hybrid'].includes(mode) ? mode : null, req.params.id);
    if (coverIds) await saveBatchModules(req.params.id, coverIds);

    // Re-sync FUTURE non-completed sessions when the batch time slot changes, so
    // trainer/student schedules reflect the edited timing. Past and completed
    // sessions keep their historical times (they already happened). Per-module
    // overrides in batch_module_trainers take precedence over the batch time_slot,
    // mirroring the logic in POST /:id/sessions/generate.
    if (time_slot !== undefined && time_slot) {
      try {
        // "Future" means from today onward on the Indian calendar — see lib/ist.js.
        const today = todayIST();
        const overrides = await db.prepare('SELECT module_id, time_slot FROM batch_module_trainers WHERE batch_id = ?').all(req.params.id);
        const ovByModule = {};
        for (const o of overrides) ovByModule[o.module_id] = o.time_slot;
        const splitSlot = (slot) => {
          if (slot && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(slot)) { const [s, e] = slot.split('-'); return [s, e]; }
          return [null, null];
        };
        const futureSessions = await db.prepare("SELECT id, module_id FROM sessions WHERE batch_id=? AND date >= ? AND status <> 'completed'").all(req.params.id, today);
        for (const s of futureSessions) {
          const slot = (s.module_id && ovByModule[s.module_id]) || time_slot;
          const [st, en] = splitSlot(slot);
          if (st && en) {
            await db.prepare('UPDATE sessions SET start_time=?, end_time=? WHERE id=?').run(st, en, s.id);
          }
        }
      } catch (e) { /* non-fatal: session re-sync is best-effort */ }
    }

    res.json({ message: 'Updated', end_date: finalEnd });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/:id/sessions/generate', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.start_date || !batch.end_date) return res.status(400).json({ error: 'Batch must have start and end dates' });
    const existing = (await db.prepare('SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=?').get(req.params.id)).cnt;
    const force = req.query.force === 'true' || req.body.force === true;
    if (existing > 0 && !force) return res.status(400).json({ error: 'Sessions already exist. Use force=true to regenerate.' });
    if (existing > 0 && force) {
      await db.prepare('DELETE FROM attendance WHERE session_id IN (SELECT id FROM sessions WHERE batch_id=?)').run(req.params.id);
      await db.prepare('DELETE FROM sessions WHERE batch_id=?').run(req.params.id);
    }
    // Load holidays for this batch centre's state only
    let holidays = [];
    try {
      if (batch.center_id) {
        const centre = await db.prepare('SELECT state FROM centers WHERE id=?').get(batch.center_id);
        if (centre && centre.state) {
          holidays = (await db.prepare('SELECT date FROM holidays WHERE state=?').all(centre.state)).map(r => r.date);
        }
      }
      if (!holidays.length) {
        holidays = (await db.prepare('SELECT date FROM holidays').all()).map(r => r.date);
      }
    } catch(e) {}
    const daysPerWeek = Math.min(batch.days_per_week || 5, 5);
    const totalSessions = batch.total_sessions || 0;
    const targetDows = DOW_MAP[daysPerWeek] || [1,2,3,4,5];
    const scheduleMode = batch.schedule_mode === 'parallel' ? 'parallel' : 'sequential';

    // Working days available in the batch period (holidays skipped)
    const workingDays = [];
    {
      let d = new Date(batch.start_date), endDate = new Date(batch.end_date);
      while (d <= endDate && workingDays.length < 600) {
        const dow = d.getDay(), ds = d.toISOString().slice(0, 10);
        if (targetDows.includes(dow) && !holidays.includes(ds)) workingDays.push(ds);
        d.setDate(d.getDate() + 1);
      }
    }

    // Syllabus modules (in order) with their topics, plus per-batch trainer/slot overrides.
    // If this batch is scoped to specific modules (batch_modules), only those are used —
    // so a single-module batch generates sessions for just that module.
    const coveredIds = (await db.prepare('SELECT module_id FROM batch_modules WHERE batch_id=?').all(req.params.id)).map(r => r.module_id);
    const modules = coveredIds.length
      ? await db.prepare(`SELECT id, title, no_of_sessions, hours_per_session FROM syllabus_modules WHERE course_id = ? AND id IN (${coveredIds.map(() => '?').join(',')}) ORDER BY module_number, id`).all(batch.course_id, ...coveredIds)
      : await db.prepare('SELECT id, title, no_of_sessions, hours_per_session FROM syllabus_modules WHERE course_id = ? ORDER BY module_number, id').all(batch.course_id);
    for (const m of modules) {
      m.topics = (await db.prepare('SELECT title FROM syllabus_topics WHERE module_id = ? ORDER BY topic_number, id').all(m.id)).map(t => t.title);
    }
    const overrides = await db.prepare('SELECT module_id, trainer_id, time_slot, room FROM batch_module_trainers WHERE batch_id = ?').all(req.params.id);
    const overrideByModule = {};
    for (const o of overrides) overrideByModule[o.module_id] = o;

    const splitSlot = (slot) => {
      if (slot && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(slot)) { const [s, e] = slot.split('-'); return [s, e]; }
      return [null, null];
    };
    const moduleSlot = (moduleId) => {
      const o = moduleId ? overrideByModule[moduleId] : null;
      return splitSlot((o && o.time_slot) || batch.time_slot);
    };
    const moduleTrainer = (moduleId) => {
      const o = moduleId ? overrideByModule[moduleId] : null;
      return (o && o.trainer_id) || batch.trainer_id || null;
    };
    const moduleRoom = (moduleId) => {
      const o = moduleId ? overrideByModule[moduleId] : null;
      return (o && o.room) || batch.room || null;
    };

    const insert = db.prepare('INSERT INTO sessions (batch_id, session_number, date, status, trainer_id, module_id, planned_topic, start_time, end_time, room) VALUES (?,?,?,?,?,?,?,?,?,?)');
    let created = 0;
    let genWarning = null;

    // Day i of `days` gets an even share of the module's topics. When a module has
    // more teaching days than topics (hours say 11 days, syllabus has 7 topics),
    // the current topic simply continues — "<topic> (contd.)" — instead of the old
    // behaviour where topics ran out and the trailing sessions were left blank.
    const topicsForDay = (topics, i, days) => {
      const T = topics.length;
      if (!T || days < 1) return null;
      const startIdx = Math.min(T - 1, Math.floor(i * T / days));
      const endIdx = Math.max(startIdx + 1, Math.floor((i + 1) * T / days));
      const slice = topics.slice(startIdx, endIdx);
      const prevStart = i > 0 ? Math.min(T - 1, Math.floor((i - 1) * T / days)) : -1;
      if (slice.length === 1 && startIdx === prevStart) return slice[0] + ' (contd.)';
      return slice.join(' | ');
    };

    if (scheduleMode === 'parallel' && modules.length > 0) {
      // Parallel: every assigned module runs each working day in its own time slot, so a
      // day can have several sessions (one per module). Each module's day count comes from
      // its own content hours divided by its daily slot hours — NOT from splitting the
      // batch's day pool proportionally (that crammed topics into too few days). Shorter
      // modules simply finish earlier; the batch runs as long as its longest module needs.
      const slotHours = (slot) => {
        if (slot && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(slot)) {
          const [s, e] = slot.split('-');
          const mins = (Number(e.slice(0,2)) * 60 + Number(e.slice(3))) - (Number(s.slice(0,2)) * 60 + Number(s.slice(3)));
          if (mins > 0) return mins / 60;
        }
        return 0;
      };
      const tracks = modules.map(m => {
        const o = overrideByModule[m.id];
        const daily = slotHours(o && o.time_slot)
          || ((Number(batch.hours_per_day) || 0) / modules.length)
          || slotHours(batch.time_slot)
          || 1;
        const content = (Number(m.no_of_sessions) || m.topics.length || 1) * (Number(m.hours_per_session) || 1);
        const days = Math.max(1, Math.ceil(content / daily));
        const cappedDays = Math.min(days, workingDays.length || 1);
        return { module: m, neededDays: days, days: cappedDays, done: 0 };
      });
      const neededDays = tracks.reduce((mx, t) => Math.max(mx, t.neededDays), 0);
      if (neededDays > workingDays.length) {
        genWarning = 'Batch period has only ' + workingDays.length + ' working days but the longest module needs ' + neededDays + ' — topics were compressed. Extend the batch end date and regenerate for the intended pace.';
      }
      let sn = 1;
      outer:
      for (const ds of workingDays) {
        let anyActive = false;
        for (const tr of tracks) {
          if (tr.done >= tr.days) continue;
          anyActive = true;
          const topicText = topicsForDay(tr.module.topics, tr.done, tr.days);
          tr.done++;
          const [st, et] = moduleSlot(tr.module.id);
          await insert.run(req.params.id, sn++, ds, 'scheduled', moduleTrainer(tr.module.id), tr.module.id, topicText, st, et, moduleRoom(tr.module.id));
          created++;
          if (created >= 600) break outer;
        }
        if (!anyActive) break;
      }
    } else {
      // Sequential: one session per working day, modules one after another in
      // syllabus order; each session carries its module's own slot and trainer.
      const count = Math.min(totalSessions || workingDays.length, workingDays.length, 600);
      const topicRows = []; // { title, module_id }
      for (const m of modules) for (const t of m.topics) topicRows.push({ title: t, module_id: m.id });
      const T = topicRows.length;
      for (let i = 0; i < count; i++) {
        let slice = [], contd = false;
        if (T) {
          const startIdx = Math.min(T - 1, Math.floor(i * T / count));
          const endIdx = Math.max(startIdx + 1, Math.floor((i + 1) * T / count));
          slice = topicRows.slice(startIdx, endIdx);
          contd = slice.length === 1 && i > 0 && startIdx === Math.min(T - 1, Math.floor((i - 1) * T / count));
        }
        const moduleId = slice.length ? slice[0].module_id : null;
        const [st, et] = moduleSlot(moduleId);
        await insert.run(req.params.id, i + 1, workingDays[i], 'scheduled', moduleTrainer(moduleId), moduleId, slice.length ? slice.map(s => s.title).join(' | ') + (contd ? ' (contd.)' : '') : null, st, et, moduleRoom(moduleId));
        created++;
      }
    }

    // Sync the stored total to what was ACTUALLY generated. For parallel batches the
    // real count comes from each module's own track (hours ÷ slot), which can differ
    // from the number typed at batch creation — leaving the old value made the batch
    // view show e.g. 0/16 while the Sessions page had 23 rows.
    if (created > 0) await db.prepare('UPDATE batches SET total_sessions=? WHERE id=?').run(created, req.params.id);

    res.json({ created, mode: scheduleMode, warning: genWarning || undefined, message: created + ' sessions generated (' + scheduleMode + ')' + (genWarning ? '. Warning: ' + genWarning : '') });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/meet-link — auto-create a recurring Google Meet link from the batch's own schedule
// (start/end date, time_slot, days_per_week) and save it as the batch's meet_link
router.post('/:id/meet-link', requirePerm('manage_batches'), async (req, res) => {
  try {
    if (!googleMeet.isConfigured()) {
      return res.status(400).json({ error: 'Google Calendar is not configured. Set it up under Settings → Integrations.' });
    }
    const batch = await db.prepare('SELECT b.*, c.name AS course_name FROM batches b LEFT JOIN courses c ON c.id = b.course_id WHERE b.id = ?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (!batch.start_date) return res.status(400).json({ error: 'Batch must have a start date' });

    let startTime = '10:00', endTime = null;
    if (batch.time_slot && batch.time_slot.includes('-')) {
      [startTime, endTime] = batch.time_slot.split('-');
    }
    if (!endTime) {
      const [h, m] = startTime.split(':').map(Number);
      const durationMins = Math.round((batch.hours_per_day || 3) * 60);
      const endTotal = h * 60 + m + durationMins;
      endTime = String(Math.floor(endTotal / 60) % 24).padStart(2, '0') + ':' + String(endTotal % 60).padStart(2, '0');
    }

    const daysPerWeek = Math.min(batch.days_per_week || 5, 5);
    const byDay = (DOW_MAP[daysPerWeek] || [1,2,3,4,5]).map(d => RRULE_DAY_CODES[d]).join(',');
    const untilDate = (batch.end_date || batch.start_date).replace(/-/g, '') + 'T235959Z';

    const { meetLink, eventId } = await googleMeet.createMeetLink({
      summary: 'Batch: ' + batch.name + (batch.course_name ? ' — ' + batch.course_name : ''),
      description: 'Auto-generated Google Meet link for batch ' + batch.name,
      startDateTime: batch.start_date + 'T' + startTime + ':00',
      endDateTime: batch.start_date + 'T' + endTime + ':00',
      timeZone: 'Asia/Kolkata',
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=' + byDay + ';UNTIL=' + untilDate],
    });

    await db.prepare('UPDATE batches SET meet_link = ? WHERE id = ?').run(meetLink, req.params.id);
    res.json({ meet_link: meetLink, event_id: eventId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/:id', requirePerm('delete_batches'), async (req, res) => {
  try {
    const batch = await db.prepare('SELECT id FROM batches WHERE id=?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const id = req.params.id;
    // ── Maker-checker (optional) ──────────────────────────────────────────────
    // Only when an admin has turned on require_approval_delete for this role.
    // Otherwise this is skipped and the delete proceeds exactly as before.
    if (req.user.role !== 'admin') {
      const rs = await getRoleSettings(req.user.role);
      if (rs.require_approval_delete) {
        await createApprovalRequest({ user: req.user, type: 'delete', resource: 'batches', resource_id: id });
        return res.status(202).json({ pending_approval: true, message: 'Deletion submitted for approval.' });
      }
    }
    await db.exec('BEGIN');
    try {
      // Clear the two-hop dependents first (these tables reference batches only
      // indirectly, via assessments / sessions, so the FK sweep below won't catch them).
      await db.prepare('DELETE FROM submissions WHERE assessment_id IN (SELECT id FROM assessments WHERE batch_id=?)').run(id);
      await db.prepare('DELETE FROM attendance WHERE session_id IN (SELECT id FROM sessions WHERE batch_id=?)').run(id);

      // Students are kept — we only detach them from the batch.
      await db.prepare('UPDATE students SET batch_id=NULL WHERE batch_id=?').run(id);

      // Sweep every table that has a foreign key pointing at batches (assessments,
      // certificates, sessions, attendance, enrollments, benchmarks, batch_modules,
      // batch_module_trainers, …) and remove its rows for this batch. Discovering the
      // list from Postgres means new child tables are handled automatically and we
      // never hit an FK-violation like benchmarks_batch_id_fkey again. Table/column
      // names come from the system catalog, so they are safe to interpolate.
      const children = await db.prepare(`
        SELECT c.relname AS table_name, a.attname AS column_name
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
        WHERE con.confrelid = 'public.batches'::regclass AND con.contype = 'f'
      `).all();
      for (const { table_name, column_name } of children) {
        if (table_name === 'students') continue; // already detached, records preserved
        await db.prepare(`DELETE FROM "${table_name}" WHERE "${column_name}" = ?`).run(id);
      }

      await db.prepare('DELETE FROM batches WHERE id=?').run(id);
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete batch: ' + err.message });
  }
});

module.exports = router;

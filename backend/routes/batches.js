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

// How many modules a parallel batch runs side by side. Two is the floor — one at a
// time is what sequential mode is for. Anything unusable (blank, 0, 1, junk) becomes
// null, which keeps the old behaviour of starting every covered module at once.
function normalizeGroupSize(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

// Hours in a 'HH:MM-HH:MM' slot; 0 when the slot is missing or malformed.
function hoursInSlot(slot) {
  if (slot && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(slot)) {
    const [s, e] = slot.split('-');
    const mins = (Number(e.slice(0, 2)) * 60 + Number(e.slice(3))) - (Number(s.slice(0, 2)) * 60 + Number(s.slice(3)));
    if (mins > 0) return mins / 60;
  }
  return 0;
}

// Spread a module's topics evenly across its teaching days. Same rule the session
// generator uses: when there are more days than topics the current topic continues
// rather than leaving the trailing days blank.
function topicsForTeachingDay(topics, i, days) {
  const T = topics.length;
  if (!T || days < 1) return null;
  const startIdx = Math.min(T - 1, Math.floor(i * T / days));
  const endIdx = Math.max(startIdx + 1, Math.floor((i + 1) * T / days));
  const slice = topics.slice(startIdx, endIdx);
  const prevStart = i > 0 ? Math.min(T - 1, Math.floor((i - 1) * T / days)) : -1;
  if (slice.length === 1 && startIdx === prevStart) return slice[0] + ' (contd.)';
  return slice.join(' | ');
}

// The centre-specific holiday list for a batch, falling back to every holiday when the
// batch has no centre or the centre's state has none of its own.
async function holidaysForBatch(batch) {
  try {
    if (batch.center_id) {
      const centre = await db.prepare('SELECT state FROM centers WHERE id=?').get(batch.center_id);
      if (centre && centre.state) {
        const rows = await db.prepare('SELECT date FROM holidays WHERE state=?').all(centre.state);
        if (rows.length) return rows.map(r => r.date);
      }
    }
    return (await db.prepare('SELECT date FROM holidays').all()).map(r => r.date);
  } catch (e) { return []; }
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
      // Measure progress against the sessions that actually exist, not the stored
      // batches.total_sessions. The stored total is set when the batch is created and
      // drifts from reality (a parallel batch generates rows for every module running
      // side by side), which pushed the bar past 100%.
      const completionPct = sessionsCount > 0 ? Math.round((sessionsDone / sessionsCount) * 100) : 0;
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

    // Per-module progress for the View Batch window. Measured against the session rows
    // that actually exist for each module, with suspended ones left out — the same rule
    // the batch completion bar uses, so the two can never disagree. Modules with no
    // sessions yet are still listed at 0%, otherwise a module nobody has scheduled would
    // quietly vanish from the batch.
    const progressModules = coveredModuleIds.length
      ? await db.prepare(`SELECT id, title, module_number FROM syllabus_modules
          WHERE course_id = ? AND id IN (${coveredModuleIds.map(() => '?').join(',')}) ORDER BY module_number, id`).all(b.course_id, ...coveredModuleIds)
      : await db.prepare('SELECT id, title, module_number FROM syllabus_modules WHERE course_id = ? ORDER BY module_number, id').all(b.course_id);
    const sessionCounts = await db.prepare(`SELECT module_id, COUNT(*) AS total, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done
      FROM sessions WHERE batch_id = ? AND status <> 'suspended' GROUP BY module_id`).all(b.id);
    const countByModule = {};
    for (const c of sessionCounts) countByModule[c.module_id] = { total: Number(c.total) || 0, done: Number(c.done) || 0 };
    const trainerByModule = {};
    for (const mt of moduleTrainers) trainerByModule[mt.module_id] = mt.trainer_name;
    const moduleProgress = progressModules.map(m => {
      const c = countByModule[m.id] || { total: 0, done: 0 };
      return {
        module_id: m.id,
        title: m.title,
        trainer_name: trainerByModule[m.id] || null,
        sessions_done: c.done,
        sessions_count: c.total,
        completion_pct: c.total > 0 ? Math.round((c.done / c.total) * 100) : 0,
      };
    });

    // Which modules could still be removed: only those with nothing taught and no
    // attendance marked. Worked out here so the batch window can show the option
    // without the user having to click and be told no.
    const conducted = await db.prepare(`SELECT module_id, COUNT(*) AS c FROM sessions
      WHERE batch_id = ? AND status = 'completed' GROUP BY module_id`).all(b.id);
    const conductedByModule = {};
    for (const c of conducted) conductedByModule[c.module_id] = Number(c.c) || 0;
    for (const m of moduleProgress) {
      m.conducted_count = conductedByModule[m.module_id] || 0;
      m.removable = coveredModuleIds.length > 1 && m.conducted_count === 0;
    }

    const moduleHistory = await db.prepare('SELECT * FROM batch_module_history WHERE batch_id=? ORDER BY created_at DESC, id DESC').all(b.id);

    res.json({ ...b, students, sessions, module_trainers: moduleTrainers, covered_module_ids: coveredModuleIds, module_progress: moduleProgress, module_history: moduleHistory });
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

// GET /:id/module-history — the audit trail of modules added to / removed from a batch
router.get('/:id/module-history', async (req, res) => {
  try {
    const rows = await db.prepare(`SELECT * FROM batch_module_history WHERE batch_id=? ORDER BY created_at DESC, id DESC`).all(req.params.id);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/modules — add one module to a batch that already exists.
//
// A batch's syllabus scope is fixed once it is created; adding is the only way it may
// grow. This never touches a session that already exists, which is the whole point: a
// trainer who has finished their module keeps every conducted class, its attendance and
// its history, and simply picks up the new module alongside. Classes for the new module
// are appended on free working days from the chosen start date, and the batch end date
// is pushed out if the module does not fit, so it always gets its full syllabus hours.
router.post('/:id/modules', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const moduleId = parseInt(req.body.module_id);
    if (!Number.isInteger(moduleId) || moduleId <= 0) return res.status(400).json({ error: 'Pick a module to add.' });
    const mod = await db.prepare('SELECT id, title, no_of_sessions, hours_per_session, master_module_id FROM syllabus_modules WHERE id=? AND course_id=?').get(moduleId, batch.course_id);
    if (!mod) return res.status(400).json({ error: 'That module does not belong to this batch\'s course.' });

    // No batch_modules rows is how "covers the whole course" is stored, so such a batch
    // already teaches every module and there is nothing left to add. Say that plainly
    // rather than writing a row that would silently shrink the batch to one module.
    const coveredIds = (await db.prepare('SELECT module_id FROM batch_modules WHERE batch_id=?').all(batchId)).map(r => r.module_id);
    if (!coveredIds.length) return res.status(400).json({ error: 'This batch already covers every module of the course, so there is nothing to add.' });
    if (coveredIds.map(Number).includes(moduleId)) return res.status(400).json({ error: `"${mod.title}" is already part of this batch.` });

    const scheduleMode = batch.schedule_mode === 'parallel' ? 'parallel' : 'sequential';
    const timeSlot = (req.body.time_slot || '').trim() || null;
    if (timeSlot && !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(timeSlot)) return res.status(400).json({ error: 'Time slot must look like 10:00-12:00.' });
    if (hoursInSlot(timeSlot) === 0 && timeSlot) return res.status(400).json({ error: 'The time slot must end after it starts.' });
    if (scheduleMode === 'parallel' && !timeSlot) return res.status(400).json({ error: 'This batch runs modules in parallel, so the new module needs its own daily time slot.' });

    // A slot that only partly overlaps an existing one can neither run beside it nor
    // queue cleanly behind it. An identical slot is fine — the module simply takes its
    // turn on days the other is not running.
    const existingSlots = await db.prepare('SELECT module_id, time_slot FROM batch_module_trainers WHERE batch_id=?').all(batchId);
    if (timeSlot) {
      for (const r of existingSlots) {
        if (r.time_slot && r.time_slot !== timeSlot && slotsOverlap(r.time_slot, timeSlot)) {
          return res.status(400).json({ error: `Slot ${timeSlot} partly overlaps ${r.time_slot}, which another module in this batch already uses. Use the same slot to take turns, or one that does not clash.` });
        }
      }
    }

    const trainerId = req.body.trainer_id ? parseInt(req.body.trainer_id) : null;
    let trainerName = null;
    if (trainerId) {
      const t = await db.prepare('SELECT t.id, u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(trainerId);
      if (!t) return res.status(400).json({ error: 'Trainer not found.' });
      trainerName = t.name;
      // Same strict qualification rule the batch form applies.
      if (mod.master_module_id) {
        const ok = await db.prepare('SELECT 1 AS ok FROM trainer_modules WHERE trainer_id=? AND module_id=?').get(trainerId, mod.master_module_id);
        if (!ok) return res.status(400).json({ error: `${trainerName} is not qualified for "${mod.title}". Add it to their modules under Trainers first.` });
      }
    }

    // ── Where the new module's classes go ────────────────────────────────────────
    // Never in the past, and never before the batch itself starts.
    const today = todayIST();
    const floor = batch.start_date && batch.start_date > today ? batch.start_date : today;
    const startDate = (req.body.start_date || '').trim() || floor;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return res.status(400).json({ error: 'Start date must look like 2026-09-01.' });
    if (startDate < floor) return res.status(400).json({ error: `Classes cannot be scheduled before ${floor}.` });

    const dailyHours = hoursInSlot(timeSlot) || Number(req.body.hours_per_day) || Number(batch.hours_per_day) || 1;
    const topics = (await db.prepare('SELECT title FROM syllabus_topics WHERE module_id=? ORDER BY topic_number, id').all(moduleId)).map(t => t.title);
    const contentHours = (Number(mod.no_of_sessions) || topics.length || 1) * (Number(mod.hours_per_session) || 1);
    const neededDays = Math.max(1, Math.ceil(contentHours / dailyHours));

    // Days already spoken for in this batch, so the new module never double-books the
    // students: skip a day if something is running in a clashing slot, or if the batch
    // is already running its full quota of modules that day.
    const busy = await db.prepare("SELECT date, module_id, start_time, end_time FROM sessions WHERE batch_id=? AND status<>'suspended'").all(batchId);
    const byDate = {};
    for (const s of busy) {
      const slot = (s.start_time && s.end_time) ? (s.start_time.slice(0, 5) + '-' + s.end_time.slice(0, 5)) : null;
      (byDate[s.date] = byDate[s.date] || []).push({ moduleId: s.module_id, slot });
    }
    const cap = scheduleMode === 'parallel' ? (Number(batch.parallel_group_size) || Infinity) : 1;
    const holidays = await holidaysForBatch(batch);
    const targetDows = DOW_MAP[Math.min(batch.days_per_week || 5, 5)] || [1, 2, 3, 4, 5];

    const days = [];
    {
      const d = new Date(startDate + 'T00:00:00Z');
      // Look at most two years ahead: enough for any realistic module, and a hard stop
      // so a misconfigured batch cannot spin here.
      for (let guard = 0; guard < 730 && days.length < neededDays; guard++, d.setUTCDate(d.getUTCDate() + 1)) {
        const ds = d.toISOString().slice(0, 10);
        if (!targetDows.includes(d.getUTCDay())) continue;
        if (holidays.includes(ds)) continue;
        const onThatDay = byDate[ds] || [];
        // Two classes at the same time is something a student cannot attend.
        if (timeSlot && onThatDay.some(x => x.slot && slotsOverlap(x.slot, timeSlot) && x.slot !== timeSlot)) continue;
        if (timeSlot && onThatDay.some(x => x.slot === timeSlot)) continue;
        if (new Set(onThatDay.map(x => x.moduleId)).size >= cap) continue;
        days.push(ds);
      }
    }
    if (!days.length) return res.status(400).json({ error: 'No free working day was found for this module from ' + startDate + ' onwards. Free up its time slot or choose a later start date.' });

    const lastDay = days[days.length - 1];
    const oldEndDate = batch.end_date;
    const newEndDate = (oldEndDate && lastDay > oldEndDate) ? lastDay : oldEndDate;
    const shortfall = neededDays - days.length;

    // ── Write ────────────────────────────────────────────────────────────────────
    const maxNo = (await db.prepare('SELECT COALESCE(MAX(session_number), 0) AS n FROM sessions WHERE batch_id=?').get(batchId)).n;
    const [st, et] = timeSlot ? timeSlot.split('-') : [null, null];
    const room = (req.body.room || '').trim() || batch.room || null;
    const rowMode = ['offline', 'online', 'hybrid'].includes(req.body.mode) ? req.body.mode : (batch.mode || 'offline');
    let created = 0;

    await db.exec('BEGIN');
    try {
      await db.prepare('INSERT INTO batch_modules (batch_id, module_id) VALUES (?,?) ON CONFLICT (batch_id, module_id) DO NOTHING').run(batchId, moduleId);
      if (trainerId) {
        await db.prepare('INSERT INTO batch_module_trainers (batch_id, trainer_id, module_id, time_slot, room, mode) VALUES (?,?,?,?,?,?) ON CONFLICT (batch_id, module_id) DO NOTHING')
          .run(batchId, trainerId, moduleId, timeSlot, room, rowMode);
      }
      const insert = db.prepare('INSERT INTO sessions (batch_id, session_number, date, status, trainer_id, module_id, planned_topic, start_time, end_time, room) VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (let i = 0; i < days.length; i++) {
        await insert.run(batchId, Number(maxNo) + i + 1, days[i], 'scheduled', trainerId, moduleId, topicsForTeachingDay(topics, i, days.length), st, et, room);
        created++;
      }
      // total_sessions is the planned size of the batch, so it has to grow with it.
      await db.prepare('UPDATE batches SET total_sessions = COALESCE(total_sessions, 0) + ? WHERE id=?').run(created, batchId);
      if (newEndDate !== oldEndDate) {
        await db.prepare('UPDATE batches SET end_date=? WHERE id=?').run(newEndDate, batchId);
      }
      await db.prepare(`INSERT INTO batch_module_history
        (batch_id, module_id, module_title, action, trainer_id, trainer_name, time_slot, starts_on, sessions_created, old_end_date, new_end_date, note, changed_by, changed_by_name)
        VALUES (?,?,?,'added',?,?,?,?,?,?,?,?,?,?)`)
        .run(batchId, moduleId, mod.title, trainerId, trainerName, timeSlot, days[0], created,
          newEndDate !== oldEndDate ? oldEndDate : null, newEndDate !== oldEndDate ? newEndDate : null,
          shortfall > 0 ? `Only ${days.length} of the ${neededDays} working days needed were free` : null,
          req.user ? req.user.id : null, req.user ? req.user.name : null);
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    res.json({
      message: `"${mod.title}" added — ${created} class${created !== 1 ? 'es' : ''} scheduled from ${days[0]} to ${lastDay}.`,
      module_id: moduleId, module_title: mod.title, sessions_created: created,
      starts_on: days[0], ends_on: lastDay,
      old_end_date: newEndDate !== oldEndDate ? oldEndDate : null,
      new_end_date: newEndDate !== oldEndDate ? newEndDate : null,
      warning: shortfall > 0 ? `Only ${days.length} of the ${neededDays} working days this module needs were free, so its topics were compressed.` : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /:id/modules/:moduleId — take a module off a batch, but only while it is still
// untaught. Once a single class has been conducted the module is permanent: its
// completed sessions and their attendance are the record of what was delivered, and
// deleting them would rewrite history.
router.delete('/:id/modules/:moduleId', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const moduleId = parseInt(req.params.moduleId);
    const batch = await db.prepare('SELECT id, name FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const coveredIds = (await db.prepare('SELECT module_id FROM batch_modules WHERE batch_id=?').all(batchId)).map(r => Number(r.module_id));
    if (!coveredIds.includes(moduleId)) return res.status(404).json({ error: 'That module is not part of this batch.' });
    // Leaving no rows behind would not empty the batch — it would silently mean "covers
    // the whole course", quietly putting every module back. Refuse instead.
    if (coveredIds.length === 1) return res.status(400).json({ error: 'A batch must teach at least one module, so the last one cannot be removed.' });

    const mod = await db.prepare('SELECT id, title FROM syllabus_modules WHERE id=?').get(moduleId);
    const conducted = (await db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE batch_id=? AND module_id=? AND status='completed'").get(batchId, moduleId)).c;
    if (Number(conducted) > 0) {
      return res.status(400).json({ error: `"${mod ? mod.title : 'This module'}" already has ${conducted} conducted class${Number(conducted) !== 1 ? 'es' : ''}, so it cannot be removed from the batch.` });
    }
    // Attendance against a not-yet-completed session still represents someone's record.
    const marked = (await db.prepare('SELECT COUNT(*) AS c FROM attendance WHERE session_id IN (SELECT id FROM sessions WHERE batch_id=? AND module_id=?)').get(batchId, moduleId)).c;
    if (Number(marked) > 0) {
      return res.status(400).json({ error: `Attendance has already been marked against this module's classes, so it cannot be removed.` });
    }

    const existing = await db.prepare('SELECT trainer_id FROM batch_module_trainers WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    let trainerName = null;
    if (existing && existing.trainer_id) {
      const t = await db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(existing.trainer_id);
      trainerName = t ? t.name : null;
    }

    let removed = 0;
    await db.exec('BEGIN');
    try {
      const r = await db.prepare('DELETE FROM sessions WHERE batch_id=? AND module_id=?').run(batchId, moduleId);
      removed = (r && r.changes) || 0;
      await db.prepare('DELETE FROM batch_module_trainers WHERE batch_id=? AND module_id=?').run(batchId, moduleId);
      await db.prepare('DELETE FROM batch_modules WHERE batch_id=? AND module_id=?').run(batchId, moduleId);
      await db.prepare('UPDATE batches SET total_sessions = GREATEST(COALESCE(total_sessions, 0) - ?, 0) WHERE id=?').run(removed, batchId);
      await db.prepare(`INSERT INTO batch_module_history
        (batch_id, module_id, module_title, action, trainer_id, trainer_name, sessions_removed, changed_by, changed_by_name)
        VALUES (?,?,?,'removed',?,?,?,?,?)`)
        .run(batchId, moduleId, mod ? mod.title : null, existing ? existing.trainer_id : null, trainerName, removed,
          req.user ? req.user.id : null, req.user ? req.user.name : null);
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    res.json({ message: `"${mod ? mod.title : 'Module'}" removed — ${removed} scheduled class${removed !== 1 ? 'es' : ''} deleted.`, sessions_removed: removed });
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
    const batch = await db.prepare('SELECT id, course_id, start_date, end_date, time_slot, schedule_mode, parallel_group_size FROM batches WHERE id=?').get(req.params.id);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const assignments = Array.isArray(req.body.assignments) ? req.body.assignments : [];
    const scheduleMode = req.body.schedule_mode || batch.schedule_mode || 'sequential';
    const groupSize = req.body.parallel_group_size !== undefined
      ? normalizeGroupSize(req.body.parallel_group_size)
      : batch.parallel_group_size;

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
      // In parallel mode every trainer teaches in their own daily slot, so each row
      // needs one.
      for (const r of slotRows) {
        if (!r.time_slot) return res.status(400).json({ error: 'In parallel mode every trainer needs their own time slot.' });
      }
      // Only a limited number of modules run at once now, and the rest queue behind
      // them, so reusing a slot for a later wave is the normal setup — two rows sharing
      // the identical slot simply never run on the same day. What is still impossible is
      // slots that *partly* overlap (10:00-12:00 and 11:00-13:00): they can neither run
      // together nor be cleanly queued, so keep rejecting those.
      for (let i = 0; i < slotRows.length; i++) {
        for (let j = i + 1; j < slotRows.length; j++) {
          const a = slotRows[i].time_slot, b = slotRows[j].time_slot;
          if (a !== b && slotsOverlap(a, b)) {
            return res.status(400).json({ error: `Time slots ${a} and ${b} partly overlap — give them the same slot to run one after the other, or slots that do not clash to run them side by side.` });
          }
        }
      }
      // Concurrency can never exceed the number of genuinely distinct slots. Say so
      // rather than silently scheduling fewer modules a day than the coordinator asked.
      const distinctSlots = new Set(slotRows.map(r => r.time_slot)).size;
      if (groupSize && distinctSlots < Math.min(groupSize, slotRows.length)) {
        return res.status(400).json({ error: `This batch is set to run ${groupSize} modules at a time, but the trainers share only ${distinctSlots} distinct time slot${distinctSlots !== 1 ? 's' : ''}. Give ${groupSize} of them different slots, or lower "Modules at a time".` });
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
    const groupSize = schedule_mode === 'parallel' ? normalizeGroupSize(req.body.parallel_group_size) : null;
    const r = await db.prepare('INSERT INTO batches (name,course_id,mode,room,meet_link,start_date,end_date,trainer_id,center_id,total_sessions,time_slot,hours_per_day,days_per_week,schedule_mode,batch_code,parallel_group_size) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(name, course_id, mode||'offline', room||null, meet_link||null, start_date, finalEnd, trainer_id||null, center_id||null, effSessions||0, time_slot||null, hours_per_day||3, days_per_week||5, schedule_mode === 'parallel' ? 'parallel' : 'sequential', finalCode, groupSize);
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
    const parallel_group_size = req.body.parallel_group_size !== undefined ? normalizeGroupSize(req.body.parallel_group_size) : undefined;
    const _fp = await checkFieldEdits(req.user.role, { edit: 'manage_batches', update: 'update_batches' }, current,
      { name, status, trainer_id, center_id, room, meet_link, start_date, end_date, time_slot, hours_per_day, days_per_week, total_sessions, schedule_mode, mode, parallel_group_size });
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

    // parallel_group_size is updated separately because it has to be clearable, and the
    // statement above is all COALESCE(?, col) — which can never write a NULL. Switching a
    // batch back to sequential must drop the old value, not leave it lying around.
    const effMode = (schedule_mode === 'parallel' || schedule_mode === 'sequential') ? schedule_mode : current.schedule_mode;
    if (effMode !== 'parallel') {
      if (current.parallel_group_size != null) {
        await db.prepare('UPDATE batches SET parallel_group_size=NULL WHERE id=?').run(req.params.id);
      }
    } else if (parallel_group_size !== undefined) {
      await db.prepare('UPDATE batches SET parallel_group_size=? WHERE id=?').run(parallel_group_size, req.params.id);
    }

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
      // How many modules may run side by side. Unset means the old behaviour — every
      // covered module at once — which needs one free slot per module.
      const groupSize = Math.max(2, Number(batch.parallel_group_size) || modules.length);
      const concurrency = Math.min(groupSize, modules.length);

      const tracks = modules.map(m => {
        const o = overrideByModule[m.id];
        // With a concurrency cap the batch's daily hours are shared between the modules
        // running *at the same time*, not between every module it covers.
        const daily = slotHours(o && o.time_slot)
          || ((Number(batch.hours_per_day) || 0) / concurrency)
          || slotHours(batch.time_slot)
          || 1;
        const content = (Number(m.no_of_sessions) || m.topics.length || 1) * (Number(m.hours_per_session) || 1);
        const days = Math.max(1, Math.ceil(content / daily));
        const cappedDays = Math.min(days, workingDays.length || 1);
        return { module: m, neededDays: days, days: cappedDays, done: 0, slot: (o && o.time_slot) || batch.time_slot || null };
      });

      // Waves run back to back, so the batch needs the longest module in each wave, not
      // just the longest module overall. Estimate by greedily filling `concurrency` lanes.
      const lanes = new Array(concurrency).fill(0);
      for (const tr of tracks) {
        const shortest = lanes.indexOf(Math.min(...lanes));
        lanes[shortest] += tr.neededDays;
      }
      const neededDays = Math.max(...lanes);
      if (neededDays > workingDays.length) {
        genWarning = 'Batch period has only ' + workingDays.length + ' working days but running '
          + concurrency + ' module' + (concurrency !== 1 ? 's' : '') + ' at a time needs ' + neededDays
          + ' — topics were compressed. Extend the batch end date and regenerate for the intended pace.';
      }

      // Rolling start: keep up to `concurrency` tracks live; the moment one finishes, the
      // next queued module takes its place the following working day. A queued module is
      // skipped if its slot clashes with a module already running that day — two classes
      // at the same time is something a student cannot attend.
      // slotsOverlap() answers "true" when either slot is unknown, which is the right
      // call for the booking checks but wrong here: it would serialise a batch that
      // simply has no per-module slots yet. An unknown slot cannot be shown to clash.
      const clashes = (a, b) => (a && b) ? slotsOverlap(a, b) : false;
      const queue = tracks.slice();
      const active = [];
      let sn = 1;
      outer:
      for (const ds of workingDays) {
        for (let i = active.length - 1; i >= 0; i--) {
          if (active[i].done >= active[i].days) active.splice(i, 1);
        }
        while (active.length < concurrency && queue.length) {
          const next = queue.findIndex(t => !active.some(a => clashes(a.slot, t.slot)));
          if (next === -1) break; // everything left clashes with what is running today
          active.push(queue.splice(next, 1)[0]);
        }
        if (!active.length) break;
        for (const tr of active) {
          const topicText = topicsForDay(tr.module.topics, tr.done, tr.days);
          tr.done++;
          const [st, et] = moduleSlot(tr.module.id);
          await insert.run(req.params.id, sn++, ds, 'scheduled', moduleTrainer(tr.module.id), tr.module.id, topicText, st, et, moduleRoom(tr.module.id));
          created++;
          if (created >= 600) break outer;
        }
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

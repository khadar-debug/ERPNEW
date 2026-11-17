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
const notify = require('../notifications');
const router = express.Router();

const { SCHEDULE_PATTERNS, SCHEDULE_PATTERN_LABELS, patternDows, daysPerWeekForPattern } = require('../lib/schedule-pattern');
const RRULE_DAY_CODES = ['SU','MO','TU','WE','TH','FR','SA'];

function slotsOverlap(slot1, slot2) {
  if (!slot1 || !slot2) return true;
  const [s1, e1] = slot1.split('-');
  const [s2, e2] = slot2.split('-');
  return !(e1 <= s2 || e2 <= s1);
}

// ── Trainer shift ────────────────────────────────────────────────────────────
// trainers.shift is the trainer's daily working window, stored 'HH:MM-HH:MM'
// (the Trainers form fixes the end at start + 9h). Until now nothing in this file
// read it: a batch could be saved at 08:00-10:00 against a 09:00-18:00 shift and
// no check objected, because the four existing gates gate on slot *format*,
// slot overlap within the batch, cross-batch trainer conflicts and module
// qualification — none of which know what hours the trainer actually works.
//
// Returns the trainer's shift when `slot` falls outside it, otherwise null. It
// deliberately says nothing (null) when either side is missing or unparseable:
// a trainer with no shift set keeps the old, unrestricted behaviour, so turning
// this on cannot invalidate data that predates it.
function shiftBreach(slot, shift) {
  const win = s => {
    const p = String(s || '').trim().split('-');
    if (p.length !== 2) return null;
    const m = t => { const x = /^(\d{1,2}):(\d{2})$/.exec(t.trim()); return x ? (+x[1]) * 60 + (+x[2]) : null; };
    const a = m(p[0]), b = m(p[1]);
    return (a === null || b === null || b <= a) ? null : { a, b };
  };
  const s = win(shift), x = win(slot);
  if (!s || !x) return null;
  return (x.a < s.a || x.b > s.b) ? shift : null;
}

const fmtShift = s => String(s || '').replace('-', '–');

// One trainer, one slot. Returns an error string ready to send, or null.
async function checkTrainerShift(db, trainerId, slot, label) {
  if (!trainerId || !slot) return null;
  const t = await db.prepare('SELECT t.shift, u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(trainerId);
  if (!t || !t.shift) return null;
  if (!shiftBreach(slot, t.shift)) return null;
  return `${t.name || 'Trainer #' + trainerId} works ${fmtShift(t.shift)}, so ${slot}${label ? ' for "' + label + '"' : ''} falls outside their shift. `
       + `Pick a slot inside their shift, or change the shift under Settings → Trainers.`;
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

// Step forward from startDateStr, counting only working days (per schedulePattern)
// and skipping public holidays, until `totalSessions` days are counted. Returns
// the date of that last session as 'YYYY-MM-DD'. All math is done in UTC so the
// result is stable regardless of the server's local timezone.
function computeBatchEndDate(startDateStr, totalSessions, schedulePattern, holidays) {
  if (!startDateStr || !totalSessions || totalSessions <= 0) return null;
  const targetDows = patternDows(schedulePattern);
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

// Immutable per-batch module UID: {batch name}-M{n}. Assigned once at creation and
// never regenerated — the sequence only ever grows, so removed modules leave a gap
// rather than shifting later UIDs.
async function nextModuleUid(batchId) {
  const b = await db.prepare('SELECT name FROM batches WHERE id=?').get(batchId);
  const r = await db.prepare(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(batch_module_uid, '^.*-M(\\d+)$', '\\1'), batch_module_uid)::int), 0) AS n
     FROM batch_modules WHERE batch_id=? AND batch_module_uid IS NOT NULL`).get(batchId);
  return ((b && b.name) || ('B' + batchId)) + '-M' + ((Number(r && r.n) || 0) + 1);
}

// Insert one batch_modules row with its immutable UID + frozen name snapshot.
// ON CONFLICT keeps an existing row (and its uid/status) untouched.
async function insertBatchModule(batchId, moduleId) {
  const existing = await db.prepare('SELECT id FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
  if (existing) return existing.id;
  const mod = await db.prepare('SELECT title FROM syllabus_modules WHERE id=?').get(moduleId);
  const uid = await nextModuleUid(batchId);
  const seq = (await db.prepare('SELECT COUNT(*) c FROM batch_modules WHERE batch_id=?').get(batchId)).c;
  const r = await db.prepare(
    `INSERT INTO batch_modules (batch_id, module_id, batch_module_uid, module_name_snap, sequence_order)
     VALUES (?,?,?,?,?) ON CONFLICT (batch_id, module_id) DO NOTHING RETURNING id`)
    .run(batchId, moduleId, uid, mod ? mod.title : null, Number(seq) || 0);
  const row = await db.prepare('SELECT id FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
  return row ? row.id : (r && r.lastInsertRowid);
}

// Replace the set of syllabus modules a batch covers. An empty list clears the
// scoping, which means the batch covers the whole course again.
// Diff-based on purpose: rows that stay keep their immutable batch_module_uid,
// status and actual_end_date — a wholesale DELETE+INSERT would silently reset them.
async function saveBatchModules(batchId, moduleIds) {
  const want = new Set((moduleIds || []).map(Number));
  const have = (await db.prepare('SELECT module_id FROM batch_modules WHERE batch_id=?').all(batchId)).map(r => Number(r.module_id));
  for (const mid of have) {
    if (!want.has(mid)) await db.prepare('DELETE FROM batch_modules WHERE batch_id=? AND module_id=?').run(batchId, mid);
  }
  for (const mid of want) {
    if (!have.includes(mid)) await insertBatchModule(batchId, mid);
  }
}

// Store per-module "start no earlier than" overrides picked on the New Batch form.
// moduleStarts is { module_id: 'YYYY-MM-DD' } — an empty string clears an override.
// Only modules that actually have a batch_modules row can carry one, dates before
// the batch start are ignored (generation never walks backwards anyway), and a
// module that already has attendance is frozen — its schedule already happened.
//
// Setting a date also MOVES the module's not-yet-taught classes onto it. Before, this
// wrote the column and stopped, so the Edit Batch card showed the admin's date while the
// classes stayed where generation first put them — batch 14's Phase 5 read 2026-08-24
// with a first class of 2026-08-28. Returns the human-readable outcome of each move so
// the save can report it; a move that cannot be placed is reported, never forced.
async function applyModuleStartOverrides(batchId, moduleStarts, batchStart) {
  const notes = [];
  if (!moduleStarts || typeof moduleStarts !== 'object' || Array.isArray(moduleStarts)) return notes;
  for (const [midRaw, d] of Object.entries(moduleStarts)) {
    const mid = parseInt(midRaw);
    if (!Number.isInteger(mid) || mid <= 0) continue;
    const clear = d === '' || d === null;
    if (!clear && !/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) continue;
    if (!clear && batchStart && d < batchStart) continue;
    const taught = await db.prepare(
      `SELECT 1 FROM sessions s JOIN attendance a ON a.session_id = s.id
       WHERE s.batch_id=? AND s.module_id=? LIMIT 1`).get(batchId, mid);
    if (taught) continue;
    await db.prepare('UPDATE batch_modules SET start_date_override=? WHERE batch_id=? AND module_id=?')
      .run(clear ? null : d, batchId, mid);
    // Clearing an override means "schedule it automatically" — that is a statement about
    // future generation, not a reason to shuffle classes that already have dates.
    if (clear) continue;
    const moved = await rescheduleModuleToStartDate(batchId, mid, String(d));
    if (moved && moved.note) notes.push(moved.note);
  }
  return notes;
}

// Move a module's not-yet-taught classes so they actually begin on the date the admin
// gave it, keeping the class COUNT identical — only the dates (and the time of day) move.
//
// What never moves: anything completed, conducted, cancelled, suspended, or carrying
// attendance. That is teaching history. If taught classes already run past the new date
// the remaining ones are re-walked from the day after the last of them, so the module
// stays in one unbroken run.
//
// The time of day comes from the module's own batch_module_trainers row, which is what
// the Edit Batch card shows and lets an admin edit. The sessions' stored times can be a
// stale copy of the batch-wide window — batch 14's Phase 5 carried 10:00-14:00 while its
// assignment said 12:00-14:00 — and that stale 4-hour width is what made the free-day
// search reject 08-24 to 08-27 as clashing with Phase 1's 10:00-12:00. Placing the module
// in the slot it is actually assigned to removes a clash that was never real.
//
// Returns { moved, from, to, note } or { moved: 0, note } — a start-date edit must never
// fail the whole batch save, and must never delete classes it cannot put back.
async function rescheduleModuleToStartDate(batchId, moduleId, newStart) {
  const label = async () => {
    const m = await db.prepare('SELECT title FROM syllabus_modules WHERE id=?').get(moduleId);
    return (m && m.title) || 'Module ' + moduleId;
  };
  const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(batchId);
  if (!batch) return { moved: 0 };
  const bm = await db.prepare('SELECT * FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
  if (!bm) return { moved: 0 };
  if (bm.status === 'completed') return { moved: 0 };

  // Movable = planned and untouched. Ordered so the run keeps its topic sequence when
  // the dates underneath it change.
  const movable = await db.prepare(`SELECT id, date FROM sessions
    WHERE batch_id=? AND module_id=? AND status='scheduled'
      AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)
    ORDER BY date, session_number, id`).all(batchId, moduleId);
  if (!movable.length) return { moved: 0 };

  const oldFirst = movable[0].date;

  // History pins the module: never re-walk on or before a class that already happened.
  const taught = await db.prepare(`SELECT MAX(date) d FROM sessions
    WHERE batch_id=? AND module_id=? AND (status IN ('completed','conducted')
      OR id IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL))`)
    .get(batchId, moduleId);
  let floor = newStart;
  if (taught && taught.d && taught.d >= floor) {
    const d = new Date(taught.d + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
    floor = d.toISOString().slice(0, 10);
  }
  if (batch.start_date && floor < batch.start_date) floor = batch.start_date;

  const assignment = await db.prepare('SELECT time_slot FROM batch_module_trainers WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
  const current = await db.prepare(`SELECT start_time, end_time FROM sessions
    WHERE batch_id=? AND module_id=? AND start_time IS NOT NULL AND end_time IS NOT NULL
    ORDER BY date, id LIMIT 1`).get(batchId, moduleId);
  const currentSlot = current ? (current.start_time.slice(0, 5) + '-' + current.end_time.slice(0, 5)) : null;
  const timeSlot = (assignment && assignment.time_slot) || currentSlot || batch.time_slot || null;
  const [newSt, newEt] = (timeSlot && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(timeSlot)) ? timeSlot.split('-') : [null, null];

  // Everything else already on the calendar. This module's own movable classes are about
  // to be re-dated, so they must not count as busy against themselves.
  const busy = await db.prepare(`SELECT date, module_id, start_time, end_time FROM sessions
    WHERE batch_id=? AND status<>'suspended'
      AND NOT (module_id=? AND status='scheduled'
        AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL))`)
    .all(batchId, moduleId);
  const byDate = {};
  for (const s of busy) {
    const slot = (s.start_time && s.end_time) ? (s.start_time.slice(0, 5) + '-' + s.end_time.slice(0, 5)) : null;
    (byDate[s.date] = byDate[s.date] || []).push({ moduleId: s.module_id, slot });
  }

  const scheduleMode = batch.schedule_mode === 'parallel' ? 'parallel' : 'sequential';
  const cap = scheduleMode === 'parallel' ? (Number(batch.parallel_group_size) || Infinity) : 1;
  const holidays = await holidaysForBatch(batch);
  const targetDows = patternDows(batch.schedule_pattern);

  const days = [];
  {
    const d = new Date(floor + 'T00:00:00Z');
    for (let guard = 0; guard < 730 && days.length < movable.length; guard++, d.setUTCDate(d.getUTCDate() + 1)) {
      const ds = d.toISOString().slice(0, 10);
      if (!targetDows.includes(d.getUTCDay())) continue;
      if (holidays.includes(ds)) continue;
      const onThatDay = byDate[ds] || [];
      if (timeSlot && onThatDay.some(x => x.slot && slotsOverlap(x.slot, timeSlot) && x.slot !== timeSlot)) continue;
      if (timeSlot && onThatDay.some(x => x.slot === timeSlot)) continue;
      if (new Set(onThatDay.map(x => x.moduleId)).size >= cap) continue;
      days.push(ds);
    }
  }
  // Partial placement would strand the tail of the module with no date at all, so the
  // whole move is refused and the existing dates are left standing.
  if (days.length < movable.length) {
    return { moved: 0, note: `"${await label()}" was left on ${oldFirst} — only ${days.length} of its ${movable.length} class day(s) are free from ${floor}` + (timeSlot ? ` in ${timeSlot}` : '') + '.' };
  }
  // Nothing to do when the classes already land where they should, in the slot they
  // should. Saving the batch form re-sends every module's date, so without this an
  // untouched module would be rewritten (and reported) on every save.
  const datesUnchanged = days.every((d, i) => d === movable[i].date);
  const timesUnchanged = !newSt || currentSlot === timeSlot;
  if (datesUnchanged && timesUnchanged) return { moved: 0 };

  for (let i = 0; i < movable.length; i++) {
    if (newSt && newEt) {
      await db.prepare('UPDATE sessions SET date=?, start_time=?, end_time=? WHERE id=?').run(days[i], newSt, newEt, movable[i].id);
    } else {
      await db.prepare('UPDATE sessions SET date=? WHERE id=?').run(days[i], movable[i].id);
    }
  }

  // The module's own planned dates and the batch's end date are both derived from the
  // real calendar, so both are re-read rather than guessed.
  const span = await db.prepare(`SELECT MIN(date) a, MAX(date) b FROM sessions
    WHERE batch_id=? AND module_id=? AND status<>'suspended'`).get(batchId, moduleId);
  if (span && span.a) {
    await db.prepare('UPDATE batch_modules SET start_date=?, end_date=? WHERE id=?').run(span.a, span.b, bm.id);
  }
  const maxDate = (await db.prepare(`SELECT MAX(date) d FROM sessions
    WHERE batch_id=? AND status NOT IN ('suspended','cancelled')`).get(batchId)).d;
  if (maxDate && maxDate !== batch.end_date) {
    await db.prepare('UPDATE batches SET end_date=? WHERE id=?').run(maxDate, batchId);
  }
  try {
    const { renumberLiveSessions } = require('./sessions');
    await renumberLiveSessions(batchId);
  } catch (e) { /* numbering is cosmetic; the dates are what matter */ }

  // A module whose slot is contended gets its days wherever they are free, which can
  // leave holes mid-run. That is the same rule Add Module and Edit Hours follow, but it
  // is not obvious from the dates alone, so say it plainly: the admin may want to free
  // the slot (or move the other module) rather than accept a broken run.
  let workingDaysInSpan = 0;
  {
    const d = new Date(days[0] + 'T00:00:00Z');
    const last = days[days.length - 1];
    for (let guard = 0; guard < 730; guard++, d.setUTCDate(d.getUTCDate() + 1)) {
      const ds = d.toISOString().slice(0, 10);
      if (ds > last) break;
      if (targetDows.includes(d.getUTCDay()) && !holidays.includes(ds)) workingDaysInSpan++;
    }
  }
  const gapped = workingDaysInSpan > days.length;

  return {
    moved: movable.length, from: oldFirst, to: days[0], gapped,
    note: `"${await label()}" moved: ${movable.length} class(es) now run ${days[0]} → ${days[days.length - 1]}`
      + (timeSlot ? ` at ${timeSlot}` : '') + ` (was from ${oldFirst}).`
      + (gapped ? ` Note: the run has gaps — ${timeSlot || 'that slot'} is already taken on some days in between.` : ''),
  };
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
//
// A module-level assignment only counts while the module is still being taught, and
// only for the dates that module actually runs. Both of those used to be ignored,
// which held a trainer's slot long after they had stopped teaching it: Prashanthi S
// finished AF-2026-007 Phase 4 on 2026-09-10 and the system still refused to give
// her 16:00-18:00 until the batch's own end date on 2026-09-17. The trainers page
// already excluded finished work (via session status), so the two screens disagreed.
async function getTrainerEngagements(db, trainerId, excludeBatchId) {
  const ex = excludeBatchId || -1;
  const asDefault = await db.prepare(
    `SELECT id, name, start_date, end_date, time_slot FROM batches
     WHERE trainer_id=? AND status<>'cancelled' AND id<>?`).all(trainerId, ex);
  // COALESCE on the dates: a module that has not been scheduled yet has no window of
  // its own, and it is still a live commitment, so it keeps blocking the whole batch
  // period rather than silently freeing the trainer.
  const asModule = await db.prepare(
    `SELECT b.id, b.name,
       COALESCE(bm.start_date, b.start_date) AS start_date,
       COALESCE(bm.end_date, b.end_date) AS end_date,
       COALESCE(bmt.time_slot, b.time_slot) AS time_slot
     FROM batch_module_trainers bmt
     JOIN batches b ON b.id=bmt.batch_id
     LEFT JOIN batch_modules bm ON bm.batch_id=bmt.batch_id AND bm.module_id=bmt.module_id
     WHERE bmt.trainer_id=? AND b.status<>'cancelled' AND b.id<>?
       AND (bm.status IS NULL OR bm.status<>'completed')`).all(trainerId, ex);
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

// Date columns come back either as 'YYYY-MM-DD' text or as a pg Date depending on the
// column's declared type, so normalise before any string comparison.
function _ymd(v) {
  if (!v) return null;
  if (v instanceof Date) {
    return v.getFullYear() + '-' + String(v.getMonth() + 1).padStart(2, '0') + '-' + String(v.getDate()).padStart(2, '0');
  }
  return String(v).slice(0, 10);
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
    // --- Timing column: the module running RIGHT NOW, not the batch-level window ---
    // batches.time_slot is derived as earliest-start → latest-end across every module
    // the batch has ever covered, finished ones included. So a batch whose first module
    // ran 11:00-13:00 keeps advertising an 11:00 start long after that module closed,
    // even though the only class still running starts at 12:00. Resolve the live slot
    // here (one query for the whole list). When nothing is running the column shows a
    // dash rather than b.time_slot: re-displaying the stale window is what made
    // AF-2026-006 advertise 10:00-14:00 after all four of its modules had finished.
    const today = (await db.prepare("SELECT to_char(CURRENT_DATE,'YYYY-MM-DD') AS d").get()).d;
    const allModRows = await db.prepare(`SELECT bm.batch_id, bm.module_id, bm.status, bm.start_date, bm.end_date,
        sm.title AS module_title, sm.module_number, bmt.time_slot
      FROM batch_modules bm
      LEFT JOIN syllabus_modules sm ON sm.id = bm.module_id
      LEFT JOIN batch_module_trainers bmt ON bmt.batch_id = bm.batch_id AND bmt.module_id = bm.module_id
      ORDER BY bm.start_date NULLS LAST, sm.module_number, bm.module_id`).all();
    const modsByBatch = {};
    for (const m of allModRows) (modsByBatch[m.batch_id] = modsByBatch[m.batch_id] || []).push(m);
    // Parallel batches run several modules side by side in different slots, so this
    // deliberately returns a list rather than picking one winner. `state` tells the
    // client why the list is empty, so a dash can explain itself on hover.
    const pickCurrentModules = (all) => {
      if (!all || !all.length) return { modules: [], upcoming: false, state: 'no_modules' };
      const mods = all.filter(m => m.status !== 'completed');
      if (!mods.length) return { modules: [], upcoming: false, state: 'all_complete' };
      const running = mods.filter(m => {
        const s = _ymd(m.start_date), e = _ymd(m.end_date);
        return s && s <= today && (!e || e >= today);
      });
      if (running.length) return { modules: running, upcoming: false, state: 'running' };
      // Nothing running today (a gap between modules) — name what starts next, so the
      // column still says something true instead of falling back to a stale window.
      const future = mods.filter(m => { const s = _ymd(m.start_date); return s && s > today; });
      if (future.length) {
        const soonest = future.reduce((a, m) => (_ymd(m.start_date) < _ymd(a.start_date) ? m : a), future[0]);
        return { modules: future.filter(m => _ymd(m.start_date) === _ymd(soonest.start_date)), upcoming: true, state: 'upcoming' };
      }
      // Live modules exist but none is dated — nothing truthful to show.
      return { modules: [], upcoming: false, state: 'unscheduled' };
    };
    const result = [];
    for (const b of rows) {
      const cur = pickCurrentModules(modsByBatch[b.id]);
      const curSlots = [...new Set(cur.modules.map(m => (m.time_slot || '').trim()).filter(Boolean))];
      // A student can be enrolled in a batch as a secondary via `enrollments` even
      // when their primary students.batch_id points elsewhere — count those too, to
      // match the "Batches:" list shown on the student's own profile.
      const studentCount = (await db.prepare(
        `SELECT COUNT(*) as cnt FROM students s WHERE s.batch_id=?
           OR EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id=s.id AND e.batch_id=? AND e.status='active')`
      ).get(b.id, b.id)).cnt;
      const sessionsDone = (await db.prepare("SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=? AND status='completed'").get(b.id)).cnt;
      // Suspended rows are kept as records but are not live classes — counting them
      // would inflate the batch's session count after a suspend/postpone.
      const sessionsCount = (await db.prepare("SELECT COUNT(*) as cnt FROM sessions WHERE batch_id=? AND status<>'suspended'").get(b.id)).cnt;
      // Measure progress against the sessions that actually exist, not the stored
      // batches.total_sessions. The stored total is set when the batch is created and
      // drifts from reality (a parallel batch generates rows for every module running
      // side by side), which pushed the bar past 100%.
      const completionPct = sessionsCount > 0 ? Math.round((sessionsDone / sessionsCount) * 100) : 0;
      result.push({ ...b, student_count: studentCount, sessions_done: sessionsDone, sessions_count: sessionsCount, completion_pct: completionPct,
        current_time_slot: curSlots.length ? curSlots.join(', ') : null,
        current_module_names: cur.modules.map(m => m.module_title).filter(Boolean),
        current_module_upcoming: cur.upcoming,
        current_module_state: cur.state,
        current_module_start: cur.modules.length ? _ymd(cur.modules[0].start_date) : null,
        current_module_end: cur.modules.length ? _ymd(cur.modules[0].end_date) : null });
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
    // Same reasoning as the list endpoint's studentCount above: pick up students
    // enrolled here only as a secondary batch (via `enrollments`), not just those
    // whose primary students.batch_id is this batch.
    const students = await db.prepare(
      `SELECT s.*, u.name FROM students s JOIN users u ON s.user_id=u.id
        WHERE s.batch_id=?
           OR EXISTS (SELECT 1 FROM enrollments e WHERE e.student_id=s.id AND e.batch_id=? AND e.status='active')`
    ).all(b.id, b.id);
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
    // MIN/MAX date double as a fallback for the module's start/end: batches whose
    // schedule was generated before batch_modules carried its own dates have NULL
    // there, but the session rows always knew when the module actually runs.
    const sessionCounts = await db.prepare(`SELECT module_id, COUNT(*) AS total, SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS done,
      MIN(date) AS first_date, MAX(date) AS last_date
      FROM sessions WHERE batch_id = ? AND status <> 'suspended' GROUP BY module_id`).all(b.id);
    const countByModule = {};
    for (const c of sessionCounts) countByModule[c.module_id] = { total: Number(c.total) || 0, done: Number(c.done) || 0, first: c.first_date || null, last: c.last_date || null };
    const trainerByModule = {};
    for (const mt of moduleTrainers) trainerByModule[mt.module_id] = mt.trainer_name;

    // Everyone who has ACTUALLY taken a class on each module, read from the session
    // rows rather than from batch_module_trainers. Two reasons that table cannot answer
    // this on its own:
    //   1. UNIQUE(batch_id, module_id) — it holds exactly ONE trainer per module, so a
    //      module handed over mid-way (batch 14 / Phase 4: Prashanthi for 9 classes,
    //      then Masood for 2) can only ever name one of the two.
    //   2. Saving the batch form deletes and re-inserts the whole batch's rows, and a
    //      completed module is not in that payload — so its trainer name disappears
    //      even though the classes are on record (batch 14 / Phase 1: Preethi, 17
    //      classes, no row left).
    // Sessions survive both, which makes them the source of truth for "who taught this".
    // Suspended sessions are excluded to match sessionCounts above.
    const taughtRows = await db.prepare(`SELECT s.module_id, s.trainer_id, u.name AS trainer_name,
        COUNT(*) AS sessions, SUM(CASE WHEN s.status='completed' THEN 1 ELSE 0 END) AS conducted,
        MIN(s.date) AS first_date, MAX(s.date) AS last_date
      FROM sessions s
      JOIN trainers t ON t.id = s.trainer_id
      JOIN users u ON u.id = t.user_id
      WHERE s.batch_id = ? AND s.trainer_id IS NOT NULL AND s.status <> 'suspended'
      GROUP BY s.module_id, s.trainer_id, u.name
      ORDER BY MIN(s.date), u.name`).all(b.id);
    const taughtByModule = {};
    for (const r of taughtRows) {
      (taughtByModule[r.module_id] = taughtByModule[r.module_id] || []).push({
        trainer_id: r.trainer_id,
        trainer_name: r.trainer_name,
        sessions: Number(r.sessions) || 0,
        conducted: Number(r.conducted) || 0,
        first_date: r.first_date || null,
        last_date: r.last_date || null,
      });
    }
    const assignedIdByModule = {};
    for (const mt of moduleTrainers) assignedIdByModule[mt.module_id] = mt.trainer_id;

    const moduleProgress = progressModules.map(m => {
      const c = countByModule[m.id] || { total: 0, done: 0 };
      const taught = taughtByModule[m.id] || [];
      const assignedId = assignedIdByModule[m.id];
      return {
        module_id: m.id,
        title: m.title,
        trainer_name: trainerByModule[m.id] || null,
        // Ordered by the date each trainer's first class fell on, so the list reads as
        // the handover actually happened. `assigned` marks the one the Trainer dropdown
        // is showing — that field stays single-valued because it decides who inherits
        // UPCOMING classes (see the reassignment block in POST /:id/module-trainers).
        taught_by: taught.map(t => ({ ...t, assigned: String(t.trainer_id) === String(assignedId) })),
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
    // Module lifecycle: 'completed' modules show a badge instead of remove/complete
    // actions. Only scoped batches have batch_modules rows to carry a status, so
    // completable is false for whole-course batches (matching the complete endpoint).
    // Reopening a completed module contradicts any certificate already issued off
    // "every module complete" (see the reopen endpoint), so the read path checks once
    // per batch. Carried as a REASON rather than by hiding the button: a completed
    // module with no visible action and no explanation is exactly the dead end that
    // made completion feel permanent in the first place.
    const certIssued = Number((await db.prepare("SELECT COUNT(*) c FROM certificates WHERE batch_id=? AND status='issued'").get(b.id)).c) || 0;
    const bmStatus = {};
    for (const r of await db.prepare('SELECT module_id, status, actual_end_date, batch_module_uid, module_name_snap, start_date, end_date, start_date_override FROM batch_modules WHERE batch_id=?').all(b.id)) {
      bmStatus[r.module_id] = r;
    }
    for (const m of moduleProgress) {
      m.conducted_count = conductedByModule[m.module_id] || 0;
      const st = bmStatus[m.module_id];
      m.module_status = st ? (st.status || 'active') : 'active';
      m.actual_end_date = st ? (st.actual_end_date || null) : null;
      m.batch_module_uid = st ? (st.batch_module_uid || null) : null;
      const sc = countByModule[m.module_id] || {};
      m.module_start_date = (st && st.start_date) || sc.first || null;
      m.module_end_date = (st && st.end_date) || sc.last || null;
      m.module_start_override = st ? (st.start_date_override || null) : null;
      m.removable = coveredModuleIds.length > 1 && m.conducted_count === 0 && m.module_status !== 'completed';
      m.completable = !!st && m.module_status !== 'completed';
      // The inverse of completable. Completion is no longer one-way: a module that was
      // closed out by mistake, or that turns out to have a class left in it, goes back
      // to active from the same card.
      m.reopenable = !!st && m.module_status === 'completed';
      m.reopen_block = (m.reopenable && certIssued)
        ? certIssued + ' certificate' + (certIssued !== 1 ? 's have' : ' has') + ' already been issued for this batch on the strength of every module being complete — reopening would contradict a document students already hold.'
        : null;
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
    const scoped = await db.prepare(`SELECT sm.id, sm.title, sm.no_of_sessions, bm.status, bm.actual_end_date,
      bm.batch_module_uid, bm.module_name_snap, bm.start_date, bm.end_date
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
    // Being ticked into the batch is not the same as being scheduled: a module can sit
    // in the scope with zero classes (assignments edited after the schedule was built,
    // or added without sessions). Such a module is exactly what this endpoint is for —
    // only reject when classes already exist, because appending a second run of the
    // same module would double-teach it.
    if (coveredIds.map(Number).includes(moduleId)) {
      const hasClasses = await db.prepare("SELECT 1 AS x FROM sessions WHERE batch_id=? AND module_id=? AND status<>'suspended' LIMIT 1").get(batchId, moduleId);
      if (hasClasses) return res.status(400).json({ error: `"${mod.title}" already has classes in this batch.` });
    }

    const scheduleMode = batch.schedule_mode === 'parallel' ? 'parallel' : 'sequential';
    const timeSlot = (req.body.time_slot || '').trim() || null;
    if (timeSlot && !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(timeSlot)) return res.status(400).json({ error: 'Time slot must look like 10:00-12:00.' });
    if (hoursInSlot(timeSlot) === 0 && timeSlot) return res.status(400).json({ error: 'The time slot must end after it starts.' });
    if (scheduleMode === 'parallel' && !timeSlot) return res.status(400).json({ error: 'This batch runs modules in parallel, so the new module needs its own daily time slot.' });

    // A slot that only partly overlaps an existing one can neither run beside it nor
    // queue cleanly behind it. An identical slot is fine — the module simply takes its
    // turn on days the other is not running.
    //
    // Only modules still being taught hold a slot. A completed one has given its slot
    // back, and counting it blocked the replacement that is meant to take it over:
    // AF-2026-006 refused Phase 2 at 12:00-16:00 because Phase 5 had "used" 12:00-14:00
    // until it was completed earlier the same day. The message names the module too,
    // since "another module in this batch" sent people hunting for a live clash that
    // was not there.
    const existingSlots = await db.prepare(`SELECT bmt.module_id, bmt.time_slot, sm.title
      FROM batch_module_trainers bmt
      LEFT JOIN batch_modules bm ON bm.batch_id=bmt.batch_id AND bm.module_id=bmt.module_id
      LEFT JOIN syllabus_modules sm ON sm.id=bmt.module_id
      WHERE bmt.batch_id=? AND (bm.status IS NULL OR bm.status<>'completed')`).all(batchId);
    if (timeSlot) {
      for (const r of existingSlots) {
        if (r.time_slot && r.time_slot !== timeSlot && slotsOverlap(r.time_slot, timeSlot)) {
          return res.status(400).json({ error: `Slot ${timeSlot} partly overlaps ${r.time_slot}, still in use by "${r.title || 'another module'}" in this batch. Use the same slot to take turns, or one that does not clash.` });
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
      // ...and the same shift rule. This module is being added now, so there is no
      // history to preserve — the slot has to be inside the trainer's hours.
      const shiftMsg = await checkTrainerShift(db, trainerId, timeSlot, mod.title);
      if (shiftMsg) return res.status(400).json({ error: shiftMsg });
    }

    // ── Where the new module's classes go ────────────────────────────────────────
    // Never before the batch itself starts. Non-admins can also never schedule into
    // the past; an admin may backdate as far as the batch start, so a module that was
    // actually taught but never entered can be recorded on its real dates.
    const today = todayIST();
    const isAdmin = req.user && req.user.role === 'admin';
    const floor = isAdmin
      ? (batch.start_date || today)
      : (batch.start_date && batch.start_date > today ? batch.start_date : today);
    // Backdating must be a deliberate choice: when no date is sent, default to today
    // (or the batch's future start), never silently into the past.
    const startDate = (req.body.start_date || '').trim() || (floor > today ? floor : today);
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
    const targetDows = patternDows(batch.schedule_pattern);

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
      const bmId = await insertBatchModule(batchId, moduleId);
      // Per-module planned dates come from the real schedule just computed. This is
      // safe to overwrite even for a pre-existing row: we only get this far when the
      // module has no classes, so any dates on the row are leftovers of a plan that
      // never happened.
      await db.prepare('UPDATE batch_modules SET start_date=?, end_date=? WHERE id=?').run(days[0], lastDay, bmId);
      if (trainerId) {
        // A sessionless module may already carry an assignment row (trainer picked but
        // classes never built — the Phase 5 shape). The admin just chose who actually
        // teaches it, and the new classes are created with that trainer, so the
        // assignment row must say the same thing.
        await db.prepare('INSERT INTO batch_module_trainers (batch_id, trainer_id, module_id, time_slot, room, mode) VALUES (?,?,?,?,?,?) ON CONFLICT (batch_id, module_id) DO UPDATE SET trainer_id=EXCLUDED.trainer_id, time_slot=EXCLUDED.time_slot, room=EXCLUDED.room, mode=EXCLUDED.mode')
          .run(batchId, trainerId, moduleId, timeSlot, room, rowMode);
      }
      const insert = db.prepare('INSERT INTO sessions (batch_id, session_number, date, status, trainer_id, module_id, batch_module_id, planned_topic, start_time, end_time, room) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      for (let i = 0; i < days.length; i++) {
        await insert.run(batchId, Number(maxNo) + i + 1, days[i], 'scheduled', trainerId, moduleId, bmId, topicsForTeachingDay(topics, i, days.length), st, et, room);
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

    if (newEndDate !== oldEndDate) {
      notify.notifyBatchWide(batchId, notify.notifyBatchEndDateChanged, {
        batchName: batch.name, oldEndDate, newEndDate,
      }).catch(() => {});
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
    // 409: the module is frozen — teaching history exists, so structural changes are refused.
    if (Number(conducted) > 0) {
      return res.status(409).json({ error: `Locked — "${mod ? mod.title : 'this module'}" already has ${conducted} conducted class${Number(conducted) !== 1 ? 'es' : ''}, so it cannot be removed from the batch.` });
    }
    // Attendance against a not-yet-completed session still represents someone's record.
    const marked = (await db.prepare('SELECT COUNT(*) AS c FROM attendance WHERE session_id IN (SELECT id FROM sessions WHERE batch_id=? AND module_id=?)').get(batchId, moduleId)).c;
    if (Number(marked) > 0) {
      return res.status(409).json({ error: `Locked — student attendance has been recorded on this module, so it cannot be removed.` });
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

// POST /:id/modules/:moduleId/complete — an admin explicitly closes out one module.
//
// Completion is always a deliberate human action, never automatic. Remaining classes
// of the module that have no attendance are cancelled (not deleted — the plan stays
// visible), the module records its actual end date, and the batch end date shrinks
// to the latest class the batch still has, freeing the module's daily slot for
// whatever is scheduled next. Classes with attendance are history and are untouched.
router.post('/:id/modules/:moduleId/complete', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const moduleId = parseInt(req.params.moduleId);
    const batch = await db.prepare('SELECT id, name, end_date, status FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const bm = await db.prepare('SELECT * FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    // Whole-course batches store no batch_modules rows; writing one here would silently
    // scope the batch down to this single module, so refuse rather than corrupt scope.
    if (!bm) return res.status(400).json({ error: 'This batch is not scoped to specific modules, so a single module cannot be marked complete on it.' });
    if (bm.status === 'completed') return res.status(400).json({ error: 'This module is already marked complete.' });
    const mod = await db.prepare('SELECT id, title FROM syllabus_modules WHERE id=?').get(moduleId);

    let cancelled = 0, newEnd = null, freedSlot = null;
    await db.exec('BEGIN');
    try {
      const r = await db.prepare(`UPDATE sessions SET status='cancelled' WHERE batch_id=? AND module_id=? AND status='scheduled'
        AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)`).run(batchId, moduleId);
      cancelled = (r && r.changes) || 0;
      await db.prepare("UPDATE batch_modules SET status='completed', actual_end_date=to_char(CURRENT_DATE,'YYYY-MM-DD') WHERE batch_id=? AND module_id=?").run(batchId, moduleId);
      // Batch end date = the latest class the batch still intends to hold. If this was
      // the longest-running module, the batch genuinely ends sooner now.
      const last = await db.prepare("SELECT MAX(date) d FROM sessions WHERE batch_id=? AND status <> 'cancelled'").get(batchId);
      if (last && last.d) { newEnd = last.d; await db.prepare('UPDATE batches SET end_date=? WHERE id=?').run(newEnd, batchId); }
      const slot = await db.prepare('SELECT time_slot, trainer_id FROM batch_module_trainers WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
      freedSlot = slot && slot.time_slot ? slot.time_slot : null;
      // Completion is reversible now (see the reopen endpoint below), so it has to
      // leave a record — otherwise a module that was completed, reopened and
      // completed again shows no trace of any of it. sessions_removed carries the
      // cancelled count: the classes are still on the plan, but they left the
      // batch's live schedule exactly as a removal would have taken them.
      let trainerName = null;
      if (slot && slot.trainer_id) {
        const t = await db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(slot.trainer_id);
        trainerName = t ? t.name : null;
      }
      await db.prepare(`INSERT INTO batch_module_history
        (batch_id, module_id, module_title, action, trainer_id, trainer_name, time_slot, sessions_removed, old_end_date, new_end_date, changed_by, changed_by_name)
        VALUES (?,?,?,'completed',?,?,?,?,?,?,?,?)`)
        .run(batchId, moduleId, mod ? mod.title : null, slot ? slot.trainer_id : null, trainerName, freedSlot, cancelled,
          newEnd && newEnd !== batch.end_date ? batch.end_date : null,
          newEnd && newEnd !== batch.end_date ? newEnd : null,
          req.user ? req.user.id : null, req.user ? req.user.name : null);
      await db.exec('COMMIT');
    } catch (e) { await db.exec('ROLLBACK'); throw e; }

    if (mod) {
      notify.notifyBatchWide(batchId, notify.notifyModuleCompleted, { batchName: batch.name, moduleTitle: mod.title }).catch(() => {});
    }

    // If that was the last one, say so. The client offers to close the batch; nothing
    // here closes it, because a batch going Completed is the admin's call to make.
    const stillOpen = (await db.prepare("SELECT COUNT(*) AS c FROM batch_modules WHERE batch_id=? AND status<>'completed'").get(batchId)).c;

    res.json({
      message: `"${mod ? mod.title : 'Module'}" marked complete — ${cancelled} remaining class${cancelled !== 1 ? 'es' : ''} cancelled.`
        + (freedSlot ? ` Slot ${freedSlot} is now free.` : ''),
      sessions_cancelled: cancelled, batch_end_date: newEnd || batch.end_date, freed_slot: freedSlot,
      all_modules_complete: stillOpen === 0, batch_status: batch.status
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/modules/:moduleId/reopen — put a completed module back to active.
//
// Completion used to be one-way, which meant a single mistaken click froze a module
// for good: every field on its card goes read-only, its schedule refuses to change
// and its actions disappear. This is the exact inverse, and it has to undo all four
// things completion did, not just the status flag:
//   1. the classes completion cancelled go back to 'scheduled'
//   2. status returns to 'active' and actual_end_date is cleared — it did not end
//   3. the batch end date grows back out to the latest class the batch now holds
//   4. the module's own planned end date follows its live schedule again
//
// Restoring the classes is safe to do by status alone: batches.js's complete endpoint
// is the ONLY place in the whole backend that ever writes status='cancelled' (every
// other kind of lost class is 'suspended' with a cancel_type, see sessions.js), so a
// cancelled class on a module is by construction one this module's completion
// cancelled. Nothing with attendance was ever cancelled either — completion skips
// those — so no marked attendance can be disturbed here.
//
// The classes come back ON THEIR ORIGINAL DATES, which for a module completed a while
// ago means past-dated scheduled classes. That is deliberate: those are the days the
// module really was meant to run, and showing them as a backlog is the truth. The
// trainer can then conduct, cancel or shift them with the tools that already exist.
router.post('/:id/modules/:moduleId/reopen', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const moduleId = parseInt(req.params.moduleId);
    const batch = await db.prepare('SELECT id, name, end_date FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const bm = await db.prepare('SELECT * FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    if (!bm) return res.status(400).json({ error: 'This batch is not scoped to specific modules, so a single module cannot be reopened on it.' });
    if (bm.status !== 'completed') return res.status(400).json({ error: 'This module is already active — only a completed module can be reopened.' });
    const mod = await db.prepare('SELECT id, title FROM syllabus_modules WHERE id=?').get(moduleId);

    // A certificate is issued off "every module of this batch is complete"
    // (certificates.js courseComplete) plus the count of conducted classes. Reopening
    // makes that false after the fact, and an issued certificate is a document already
    // in a student's hands — it cannot be quietly contradicted. Refuse instead.
    const issued = await db.prepare("SELECT COUNT(*) c FROM certificates WHERE batch_id=? AND status='issued'").get(batchId);
    if (Number(issued.c) > 0) {
      return res.status(409).json({ error: `${Number(issued.c)} certificate${Number(issued.c) !== 1 ? 's have' : ' has'} already been issued for this batch on the strength of every module being complete. Reopening a module would contradict a document students already hold — cancel those certificates first if this really has to be undone.` });
    }

    const toRestore = await db.prepare(`SELECT id, date FROM sessions
      WHERE batch_id=? AND module_id=? AND status='cancelled' ORDER BY date, start_time`).all(batchId, moduleId);

    // Completion reported the module's slot as freed, and + Add Module may well have
    // scheduled another module straight into it — the scheduler only avoids days where
    // something LIVE is running, and these classes were cancelled. Reviving them could
    // therefore double-book a day, so check the real session rows (date + clock time)
    // rather than the batch_module_trainers slot, which does not know about per-day
    // moves. Rows with no times recorded are skipped: no window means no clash to find.
    const clashes = await db.prepare(`SELECT c.date, c.start_time, c.end_time,
        COALESCE(sm.title, 'another module') AS other_title
      FROM sessions c
      JOIN sessions o ON o.batch_id = c.batch_id AND o.date = c.date AND o.id <> c.id
      LEFT JOIN syllabus_modules sm ON sm.id = o.module_id
      WHERE c.batch_id=? AND c.module_id=? AND c.status='cancelled'
        AND COALESCE(o.module_id,0) <> COALESCE(c.module_id,0)
        AND o.status NOT IN ('cancelled','suspended')
        AND c.start_time IS NOT NULL AND c.end_time IS NOT NULL
        AND o.start_time IS NOT NULL AND o.end_time IS NOT NULL
        AND c.start_time < o.end_time AND o.start_time < c.end_time
      ORDER BY c.date`).all(batchId, moduleId);
    if (clashes.length) {
      const f = clashes[0];
      return res.status(409).json({
        error: `Reopening this module would put ${clashes.length} class${clashes.length !== 1 ? 'es' : ''} back on a day already taken — ${f.date} at ${f.start_time}\u2013${f.end_time} is "${f.other_title}". The slot was freed when the module was completed and has since been used. Move the clashing classes first.`
      });
    }

    // A module whose batch_module_trainers row is gone reopens with no trainer in the
    // Trainer dropdown. Worth saying out loud rather than refusing — an unassigned
    // active module is exactly the state the batch form exists to fix, and refusing
    // would trap the module in the frozen state this endpoint is here to escape.
    const assign = await db.prepare('SELECT trainer_id, time_slot FROM batch_module_trainers WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    const trainerMissing = !(assign && assign.trainer_id);
    let trainerName = null;
    if (assign && assign.trainer_id) {
      const t = await db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(assign.trainer_id);
      trainerName = t ? t.name : null;
    }

    let restored = 0, newEnd = null;
    await db.exec('BEGIN');
    try {
      if (toRestore.length) {
        const r = await db.prepare(`UPDATE sessions SET status='scheduled'
          WHERE id IN (${toRestore.map(() => '?').join(',')})`).run(...toRestore.map(s => s.id));
        restored = (r && r.changes) || 0;
      }
      await db.prepare("UPDATE batch_modules SET status='active', actual_end_date=NULL WHERE batch_id=? AND module_id=?").run(batchId, moduleId);
      // The batch end date shrank when the module completed; with these classes live
      // again the batch genuinely runs longer, so recompute it the same way completion
      // did — outward this time.
      const last = await db.prepare("SELECT MAX(date) d FROM sessions WHERE batch_id=? AND status <> 'cancelled'").get(batchId);
      if (last && last.d && last.d !== batch.end_date) {
        newEnd = last.d;
        await db.prepare('UPDATE batches SET end_date=? WHERE id=?').run(newEnd, batchId);
      }
      // Module planned end follows its live schedule, matching cancel-date's rule.
      const mx = await db.prepare(`SELECT MAX(date) d FROM sessions WHERE batch_id=? AND module_id=? AND status NOT IN ('suspended','cancelled')`).get(batchId, moduleId);
      if (mx && mx.d) await db.prepare('UPDATE batch_modules SET end_date=? WHERE id=?').run(mx.d, bm.id);
      await db.prepare(`INSERT INTO batch_module_history
        (batch_id, module_id, module_title, action, trainer_id, trainer_name, time_slot, sessions_restored, old_end_date, new_end_date, note, changed_by, changed_by_name)
        VALUES (?,?,?,'reopened',?,?,?,?,?,?,?,?,?)`)
        .run(batchId, moduleId, mod ? mod.title : null, assign ? assign.trainer_id : null, trainerName,
          assign ? assign.time_slot : null, restored,
          newEnd ? batch.end_date : null, newEnd || null,
          bm.actual_end_date ? 'Was marked complete on ' + bm.actual_end_date : null,
          req.user ? req.user.id : null, req.user ? req.user.name : null);
      await db.exec('COMMIT');
    } catch (e) { await db.exec('ROLLBACK'); throw e; }

    // Deliberately silent. Completion emailed the batch that the module had finished;
    // a "module reopened" message to every student turns an internal correction into
    // 30 questions nobody can answer yet. Whatever changes for students next — a class
    // rescheduled, a new deadline — notifies them on its own.
    res.json({
      message: `"${mod ? mod.title : 'Module'}" is active again`
        + (restored ? ` — ${restored} cancelled class${restored !== 1 ? 'es are' : ' is'} back on the schedule, on ${restored !== 1 ? 'their' : 'its'} original date${restored !== 1 ? 's' : ''}.` : ' — it had no cancelled classes left to restore.')
        + (newEnd ? ` Batch end date is now ${newEnd}.` : ''),
      sessions_restored: restored,
      first_restored_date: toRestore.length ? toRestore[0].date : null,
      batch_end_date: newEnd || batch.end_date,
      trainer_missing: trainerMissing,
      was_completed_on: bm.actual_end_date || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/complete — close out the whole batch.
//
// Offered, never applied automatically, when the last module is marked complete.
// Without it a finished batch sits at Active forever: AF-2026-006 was 42/42 with all
// four of its modules done and still listed as running. Closing is a deliberate click,
// the same rule module completion follows. Deliberately not routed through PUT /:id,
// which recomputes end_date from the session count and would undo the shrink that
// module completion just applied.
router.post('/:id/complete', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const batch = await db.prepare('SELECT id, name, status FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    if (batch.status === 'completed') return res.status(400).json({ error: 'This batch is already marked complete.' });
    if (batch.status === 'cancelled') return res.status(400).json({ error: 'This batch is cancelled, so it cannot be marked complete.' });
    const open = (await db.prepare("SELECT COUNT(*) AS c FROM batch_modules WHERE batch_id=? AND status<>'completed'").get(batchId)).c;
    if (open > 0) return res.status(400).json({ error: `${open} module${open !== 1 ? 's are' : ' is'} still active — complete them before closing the batch.` });
    await db.prepare("UPDATE batches SET status='completed' WHERE id=?").run(batchId);
    res.json({ message: `"${batch.name}" marked complete.`, status: 'completed' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /:id/modules/:moduleId/cancel-date — one class day of one module is lost
// (trainer sick, venue issue, unplanned holiday). The day is blocked and every
// remaining class of that module SHIFTS FORWARD one working day — classes are never
// dumped at the end of the schedule. Reuses the institute-wide suspendAndShift
// engine, which already cascades the module's own track, renumbers live sessions
// and extends the batch end date atomically.
// Body: { date: 'YYYY-MM-DD', reason: 'trainer_unavailable'|'unplanned_holiday'|'venue_issue'|'other', note }
router.post('/:id/modules/:moduleId/cancel-date', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const moduleId = parseInt(req.params.moduleId);
    const date = (req.body.date || req.body.cancelled_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    const cancelType = ['trainer_unavailable', 'unplanned_holiday', 'venue_issue', 'other'].includes(req.body.reason) ? req.body.reason : 'other';
    const note = (req.body.note || '').trim();
    const reason = note || ({ trainer_unavailable: 'Trainer unavailable', unplanned_holiday: 'Unplanned holiday', venue_issue: 'Venue issue', other: 'Class cancelled' })[cancelType];

    const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const bm = await db.prepare('SELECT * FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    if (bm && bm.status === 'completed') return res.status(409).json({ error: 'This module is marked complete — its schedule can no longer change.' });

    const toSuspend = await db.prepare(
      `SELECT * FROM sessions WHERE batch_id=? AND COALESCE(module_id,0)=? AND date=? AND status='scheduled'`).all(batchId, moduleId, date);
    if (!toSuspend.length) return res.status(400).json({ error: 'No scheduled class of this module on ' + date + ' — nothing to cancel (completed classes are left untouched).' });
    const attended = await db.prepare(
      `SELECT COUNT(*) c FROM attendance WHERE session_id IN (${toSuspend.map(() => '?').join(',')})`).get(...toSuspend.map(s => s.id));
    if (Number(attended.c) > 0) return res.status(409).json({ error: 'Attendance is already recorded for this class — a taught day cannot be cancelled.' });

    const { suspendAndShift } = require('./sessions');
    const notifyStudents = req.body.notify !== false;
    let result;
    await db.exec('BEGIN');
    try {
      result = await suspendAndShift(batch, toSuspend, reason, new Set([date]), cancelType, { notify: notifyStudents });
      // Module planned end follows its real (live) schedule.
      if (bm) {
        const mx = await db.prepare(`SELECT MAX(date) d FROM sessions WHERE batch_id=? AND module_id=? AND status NOT IN ('suspended','cancelled')`).get(batchId, moduleId);
        if (mx && mx.d) await db.prepare('UPDATE batch_modules SET end_date=? WHERE id=?').run(mx.d, bm.id);
      }
      await db.exec('COMMIT');
    } catch (e) { await db.exec('ROLLBACK'); throw e; }

    const newBatch = await db.prepare('SELECT end_date FROM batches WHERE id=?').get(batchId);
    const newBm = bm ? await db.prepare('SELECT end_date FROM batch_modules WHERE id=?').get(bm.id) : null;
    res.json({
      message: 'Class on ' + date + ' cancelled — remaining classes shifted forward.',
      cancelled_date: date,
      sessions_shifted: result.moved,
      module_end_date_new: newBm ? newBm.end_date : null,
      batch_end_date_new: newBatch ? newBatch.end_date : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /:id/modules/:moduleId/hours — change an existing module's daily pace.
// Attended classes are the record of what was already taught and are never
// touched; only this module's not-yet-attended scheduled classes are re-walked
// at the new hours/day, using the same free-working-day logic as adding a module.
// Body: { hours_per_day: number }
router.put('/:id/modules/:moduleId/hours', requirePerm('manage_batches'), async (req, res) => {
  try {
    const batchId = parseInt(req.params.id);
    const moduleId = parseInt(req.params.moduleId);
    const newHoursPerDay = Number(req.body.hours_per_day);
    if (!(newHoursPerDay > 0)) return res.status(400).json({ error: 'hours_per_day must be a positive number.' });

    const batch = await db.prepare('SELECT * FROM batches WHERE id=?').get(batchId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });
    const bm = await db.prepare('SELECT * FROM batch_modules WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    if (!bm) return res.status(400).json({ error: 'This batch is not scoped to specific modules, so a single module\'s pace cannot be edited on it.' });
    if (bm.status === 'completed') return res.status(409).json({ error: 'This module is marked complete — its schedule can no longer change.' });
    const mod = await db.prepare('SELECT id, title, no_of_sessions, hours_per_session FROM syllabus_modules WHERE id=?').get(moduleId);
    if (!mod) return res.status(404).json({ error: 'Module not found' });

    const attended = await db.prepare(`SELECT COUNT(*) c, MAX(date) d FROM sessions
      WHERE batch_id=? AND module_id=? AND id IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)`)
      .get(batchId, moduleId);
    const attendedCount = Number(attended.c) || 0;

    const topics = (await db.prepare('SELECT title FROM syllabus_topics WHERE module_id=? ORDER BY topic_number, id').all(moduleId)).map(t => t.title);
    const contentHours = (Number(mod.no_of_sessions) || topics.length || 1) * (Number(mod.hours_per_session) || 1);
    const newNeededDays = Math.max(1, Math.ceil(contentHours / newHoursPerDay));
    if (newNeededDays <= attendedCount) {
      return res.status(400).json({ error: `At ${newHoursPerDay}h/day this module needs only ${newNeededDays} day(s), but ${attendedCount} have already been taught. Pick a higher hours/day.` });
    }
    const remainingDaysNeeded = newNeededDays - attendedCount;

    // Preserve this module's existing trainer/room/mode; only the slot's end time
    // moves (always start + hours, never entered manually).
    const assignment = await db.prepare('SELECT * FROM batch_module_trainers WHERE batch_id=? AND module_id=?').get(batchId, moduleId);
    const slotStart = assignment && assignment.time_slot ? assignment.time_slot.split('-')[0] : null;
    let newTimeSlot = null;
    if (slotStart) {
      const [sh, sm] = slotStart.split(':').map(Number);
      const endMins = sh * 60 + sm + Math.round(newHoursPerDay * 60);
      if (endMins > 24 * 60) {
        return res.status(400).json({ error: `${newHoursPerDay}h/day from ${slotStart} would run past midnight — pick a lower hours/day or an earlier start.` });
      }
      const eh = Math.floor(endMins / 60), em = endMins % 60;
      newTimeSlot = `${slotStart}-${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
      // The end time is derived here, never typed, so raising hours/day is a way to
      // push a trainer past their shift end without ever naming a slot. Check the
      // computed window, otherwise this dialog quietly bypasses the rule the batch
      // form enforces.
      const shiftMsg = await checkTrainerShift(db, assignment && assignment.trainer_id, newTimeSlot, mod.title);
      if (shiftMsg) return res.status(400).json({ error: shiftMsg });
    }
    const [newSt, newEt] = newTimeSlot ? newTimeSlot.split('-') : [null, null];

    // Anchor: the day after the last attended class, or (nothing attended yet)
    // this module's own planned start — never before today.
    const today = todayIST();
    let floor;
    if (attendedCount > 0 && attended.d) {
      const d = new Date(attended.d + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
      floor = d.toISOString().slice(0, 10);
    } else {
      floor = (bm.start_date && bm.start_date > today) ? bm.start_date : today;
    }

    const scheduleMode = batch.schedule_mode === 'parallel' ? 'parallel' : 'sequential';
    const cap = scheduleMode === 'parallel' ? (Number(batch.parallel_group_size) || Infinity) : 1;
    const holidays = await holidaysForBatch(batch);
    const targetDows = patternDows(batch.schedule_pattern);
    // Everything else already on the calendar (this module's own not-yet-attended
    // sessions are about to be deleted and re-walked, so they must not count as
    // "busy" against themselves).
    const busy = await db.prepare("SELECT date, module_id, start_time, end_time FROM sessions WHERE batch_id=? AND status<>'suspended' AND NOT (module_id=? AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL))")
      .all(batchId, moduleId);
    const byDate = {};
    for (const s of busy) {
      const slot = (s.start_time && s.end_time) ? (s.start_time.slice(0, 5) + '-' + s.end_time.slice(0, 5)) : null;
      (byDate[s.date] = byDate[s.date] || []).push({ moduleId: s.module_id, slot });
    }

    const days = [];
    {
      const d = new Date(floor + 'T00:00:00Z');
      for (let guard = 0; guard < 730 && days.length < remainingDaysNeeded; guard++, d.setUTCDate(d.getUTCDate() + 1)) {
        const ds = d.toISOString().slice(0, 10);
        if (!targetDows.includes(d.getUTCDay())) continue;
        if (holidays.includes(ds)) continue;
        const onThatDay = byDate[ds] || [];
        if (newTimeSlot && onThatDay.some(x => x.slot && slotsOverlap(x.slot, newTimeSlot) && x.slot !== newTimeSlot)) continue;
        if (newTimeSlot && onThatDay.some(x => x.slot === newTimeSlot)) continue;
        if (new Set(onThatDay.map(x => x.moduleId)).size >= cap) continue;
        days.push(ds);
      }
    }
    if (!days.length) return res.status(400).json({ error: 'No free working day was found for the remaining classes from ' + floor + ' onwards. Free up its time slot or try a different pace.' });

    let regenerated = 0;
    await db.exec('BEGIN');
    try {
      await db.prepare(`DELETE FROM sessions WHERE batch_id=? AND module_id=? AND status='scheduled'
        AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)`).run(batchId, moduleId);

      const maxNo = (await db.prepare('SELECT COALESCE(MAX(session_number), 0) AS n FROM sessions WHERE batch_id=?').get(batchId)).n;
      const room = assignment ? assignment.room : batch.room;
      const trainerId = assignment ? assignment.trainer_id : null;
      const insert = db.prepare('INSERT INTO sessions (batch_id, session_number, date, status, trainer_id, module_id, batch_module_id, planned_topic, start_time, end_time, room) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      for (let i = 0; i < days.length; i++) {
        const dayIdx = attendedCount + i;
        await insert.run(batchId, Number(maxNo) + i + 1, days[i], 'scheduled', trainerId, moduleId, bm.id,
          topicsForTeachingDay(topics, dayIdx, newNeededDays), newSt, newEt, room);
        regenerated++;
      }
      if (newTimeSlot && assignment) {
        await db.prepare('UPDATE batch_module_trainers SET time_slot=? WHERE batch_id=? AND module_id=?').run(newTimeSlot, batchId, moduleId);
      }

      const { renumberLiveSessions } = require('./sessions');
      const liveCount = await renumberLiveSessions(batchId);

      const moduleEnd = days[days.length - 1];
      await db.prepare('UPDATE batch_modules SET end_date=? WHERE id=?').run(moduleEnd, bm.id);
      const maxDate = (await db.prepare(`SELECT MAX(date) d FROM sessions WHERE batch_id=? AND status NOT IN ('suspended','cancelled')`).get(batchId)).d;
      await db.prepare('UPDATE batches SET total_sessions=?, end_date=? WHERE id=?').run(liveCount, maxDate || batch.end_date, batchId);

      await db.exec('COMMIT');
    } catch (e) { await db.exec('ROLLBACK'); throw e; }

    const newBatch = await db.prepare('SELECT end_date FROM batches WHERE id=?').get(batchId);
    res.json({
      message: `"${mod.title}" re-paced to ${newHoursPerDay}h/day — ${attendedCount} day(s) already taught, ${regenerated} remaining day(s) rescheduled.`,
      sessions_regenerated: regenerated,
      module_end_date_new: (await db.prepare('SELECT end_date FROM batch_modules WHERE id=?').get(bm.id)).end_date,
      batch_end_date_new: newBatch ? newBatch.end_date : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /:id/trainer-changes — the audit trail of mid-batch trainer handovers
router.get('/:id/trainer-changes', async (req, res) => {
  try {
    const rows = await db.prepare('SELECT * FROM trainer_change_log WHERE batch_id=? ORDER BY created_at DESC, id DESC').all(req.params.id);
    res.json(rows);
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
    // Only modules still being taught hold a slot — see the same rule on the
    // add-a-module route. A completed module has handed its slot back, so it must not
    // block the module taking over from it (AF-2026-007: Capstone at 14:30-16:30
    // refused because a finished Phase 1 still "held" 14:00-16:00).
    const doneRows = await db.prepare("SELECT module_id FROM batch_modules WHERE batch_id=? AND status='completed'").all(req.params.id);
    const completedModuleIds = new Set(doneRows.map(r => Number(r.module_id)));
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
      // A row counts as finished only when every module on it is completed; one module
      // still running keeps the row — and its slot — live.
      if (moduleIds.length) slotRows.push({ trainer_id: a.trainer_id, time_slot: timeSlot,
        completed: moduleIds.every(id => completedModuleIds.has(Number(id))) });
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

    // Completed rows are dropped from the slot rules only — they stay in slotRows for
    // the cross-batch trainer availability check below, which is a different question.
    const liveSlotRows = slotRows.filter(r => !r.completed);
    if (scheduleMode === 'parallel' && liveSlotRows.length > 1) {
      // In parallel mode every trainer teaches in their own daily slot, so each row
      // needs one.
      for (const r of liveSlotRows) {
        if (!r.time_slot) return res.status(400).json({ error: 'In parallel mode every trainer needs their own time slot.' });
      }
      // Only a limited number of modules run at once now, and the rest queue behind
      // them, so reusing a slot for a later wave is the normal setup — two rows sharing
      // the identical slot simply never run on the same day. What is still impossible is
      // slots that *partly* overlap (10:00-12:00 and 11:00-13:00): they can neither run
      // together nor be cleanly queued, so keep rejecting those.
      for (let i = 0; i < liveSlotRows.length; i++) {
        for (let j = i + 1; j < liveSlotRows.length; j++) {
          const a = liveSlotRows[i].time_slot, b = liveSlotRows[j].time_slot;
          if (a !== b && slotsOverlap(a, b)) {
            return res.status(400).json({ error: `Time slots ${a} and ${b} partly overlap — give them the same slot to run one after the other, or slots that do not clash to run them side by side.` });
          }
        }
      }
      // Concurrency can never exceed the number of genuinely distinct slots. Say so
      // rather than silently scheduling fewer modules a day than the coordinator asked.
      const distinctSlots = new Set(liveSlotRows.map(r => r.time_slot)).size;
      if (groupSize && distinctSlots < Math.min(groupSize, liveSlotRows.length)) {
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

    // Shift check: the slot must sit inside the trainer's working hours. Runs on
    // `liveSlotRows`, so a completed module keeps whatever slot it was actually
    // taught in — this route deletes and re-inserts every row on each save, and
    // validating history would make an untouched batch impossible to re-save
    // (AF-2026-011 holds a finished 08:00-10:00 against a 09:00-18:00 shift).
    for (const r of liveSlotRows) {
      const msg = await checkTrainerShift(db, r.trainer_id, r.time_slot, null);
      if (msg) return res.status(400).json({ error: msg });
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
    const trainerChangeNotifications = [];
    await db.exec('BEGIN');
    try {
      await db.prepare('DELETE FROM batch_module_trainers WHERE batch_id=?').run(req.params.id);
      const ins = db.prepare('INSERT INTO batch_module_trainers (batch_id, trainer_id, module_id, time_slot, room, mode) VALUES (?,?,?,?,?,?)');
      for (const row of flatRows) await ins.run(req.params.id, row.trainer_id, row.module_id, row.time_slot, row.room, row.mode);
      if (req.body.schedule_mode === 'sequential' || req.body.schedule_mode === 'parallel') {
        await db.prepare('UPDATE batches SET schedule_mode=? WHERE id=?').run(req.body.schedule_mode, req.params.id);
      }
      // Mid-batch faculty change: when a module's trainer was replaced, move only
      // that module's NOT-YET-CONDUCTED sessions from the old trainer to the new
      // one. A session can still be status='scheduled' after attendance has been
      // recorded on it (completion is always a separate explicit action — see
      // transfer-sessions below), so status alone is not a safe guard: exclude
      // any session with an attendance row the same way transfer-sessions does.
      // Sessions manually given to a substitute are left alone.
      const ATTENDANCE_GUARD = "AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)";
      for (const row of flatRows) {
        const oldT = oldTrainerByModule[row.module_id];
        if (oldT && Number(oldT) !== Number(row.trainer_id)) {
          const r = await db.prepare(`UPDATE sessions SET trainer_id=? WHERE batch_id=? AND module_id=? AND status='scheduled' AND trainer_id=? ${ATTENDANCE_GUARD}`)
            .run(row.trainer_id, req.params.id, row.module_id, oldT);
          const moved = (r && r.changes) || 0;
          sessionsMoved += moved;
          // Audit trail: mirrors transfer-sessions' trainer_change_log entry, but
          // scoped to this one module (module_id set) rather than the whole batch.
          // Logged EVEN when zero sessions moved: swapping the trainer on a module
          // whose classes are all taught changes who the batch says taught it, and
          // that quiet rewrite is exactly what the faculty-change record exists to
          // catch (Batch 14's Phase 4/5 mess was made of edits like this). Only
          // the student notification stays tied to classes actually moving.
          try {
            const [oldTr, newTr] = await Promise.all([
              db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(oldT),
              db.prepare('SELECT u.name FROM trainers t JOIN users u ON u.id=t.user_id WHERE t.id=?').get(row.trainer_id),
            ]);
            const eff = await db.prepare("SELECT MIN(date) d FROM sessions WHERE batch_id=? AND module_id=? AND trainer_id=? AND status='scheduled'")
              .get(req.params.id, row.module_id, row.trainer_id);
            await db.prepare(`INSERT INTO trainer_change_log
              (batch_id, module_id, old_trainer_id, old_trainer_name, new_trainer_id, new_trainer_name, effective_from, sessions_moved, reason, changed_by, changed_by_name)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
              .run(req.params.id, row.module_id, oldT, oldTr ? oldTr.name : null, row.trainer_id, newTr ? newTr.name : null,
                eff && eff.d ? eff.d : null, moved,
                moved > 0 ? 'Module-trainer reassignment' : 'Module-trainer reassignment (no upcoming classes — conducted classes keep their original trainer)',
                req.user.id, req.user.name || null);
            if (moved > 0) {
              const mod = await db.prepare('SELECT title FROM syllabus_modules WHERE id=?').get(row.module_id);
              trainerChangeNotifications.push({ moduleTitle: mod ? mod.title : null, newTrainerName: newTr ? newTr.name : null, effectiveFrom: eff && eff.d ? eff.d : null });
            }
          } catch (e) { /* the reassignment already succeeded — never fail it over audit logging */ }
        }
        // A module that previously had NO trainer leaves its sessions unassigned
        // (trainer_id NULL). Now that it has one, that trainer claims those
        // orphaned upcoming sessions so they stop showing without a trainer.
        // (An unassigned session cannot have attendance recorded against it, so
        // the attendance guard is not needed here — kept for defense-in-depth.)
        const r2 = await db.prepare(`UPDATE sessions SET trainer_id=? WHERE batch_id=? AND module_id=? AND status='scheduled' AND trainer_id IS NULL ${ATTENDANCE_GUARD}`)
          .run(row.trainer_id, req.params.id, row.module_id);
        sessionsMoved += (r2 && r2.changes) || 0;
      }
      await db.exec('COMMIT');
    } catch (e) {
      await db.exec('ROLLBACK');
      throw e;
    }

    if (trainerChangeNotifications.length) {
      const batchName = (await db.prepare('SELECT name FROM batches WHERE id=?').get(req.params.id) || {}).name;
      for (const tc of trainerChangeNotifications) {
        notify.notifyBatchWide(req.params.id, notify.notifyTrainerChanged, { batchName, ...tc }).catch(() => {});
      }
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
    // A session's status can still be 'scheduled' after attendance was marked
    // (completion is always explicit, never automatic), so status alone is not a
    // safe guard: sessions with attendance are delivered history and must keep
    // their original trainer. Only sessions with NO attendance rows may move.
    let q = `UPDATE sessions SET trainer_id=? WHERE batch_id=? AND status='scheduled' AND trainer_id IS DISTINCT FROM ?
      AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)`;
    const params = [to_trainer_id, req.params.id, to_trainer_id];
    if (from_trainer_id === 'none') { q += ' AND trainer_id IS NULL'; }
    else if (from_trainer_id) { q += ' AND trainer_id=?'; params.push(from_trainer_id); }
    const r = await db.prepare(q).run(...params);
    const n = (r && r.changes) || 0;
    if (n > 0) {
      // Log the takeover: who was replaced, who took over, from which date onward.
      try {
        const eff = await db.prepare(`SELECT MIN(date) d FROM sessions WHERE batch_id=? AND trainer_id=? AND status='scheduled'
          AND id NOT IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)`).get(req.params.id, to_trainer_id);
        const oldT = (from_trainer_id && from_trainer_id !== 'none')
          ? await db.prepare('SELECT t.id, u.name FROM trainers t LEFT JOIN users u ON t.user_id=u.id WHERE t.id=?').get(from_trainer_id) : null;
        await db.prepare(`INSERT INTO trainer_change_log
          (batch_id, old_trainer_id, old_trainer_name, new_trainer_id, new_trainer_name, effective_from, sessions_moved, reason, changed_by, changed_by_name)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          req.params.id, oldT ? oldT.id : null, oldT ? oldT.name : (from_trainer_id === 'none' ? '(unassigned)' : null),
          to_trainer_id, t.name || null, eff && eff.d ? eff.d : null, n,
          (req.body && req.body.reason || '').trim() || null, req.user.id, req.user.name || null);
        notify.notifyBatchWide(req.params.id, notify.notifyTrainerChanged, {
          batchName: batch.name, newTrainerName: t.name, effectiveFrom: eff && eff.d ? eff.d : null,
        }).catch(() => {});
      } catch (e) { /* the transfer itself succeeded — never fail it over logging */ }
    }
    res.json({ transferred: n, trainer_name: t.name || ('trainer #' + to_trainer_id),
      message: n + ' remaining session' + (n === 1 ? '' : 's') + ' transferred to ' + (t.name || 'the selected trainer')
        + ' — sessions with recorded attendance stay with their original trainer' });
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
    const { name, course_id, mode, room, meet_link, start_date, end_date, trainer_id, center_id, total_sessions, time_slot, hours_per_day, schedule_mode } = req.body;
    const schedulePattern = SCHEDULE_PATTERNS[req.body.schedule_pattern] ? req.body.schedule_pattern : 'weekdays';
    const days_per_week = daysPerWeekForPattern(schedulePattern);
    if (trainer_id) {
      const conflict = await checkTrainerConflictDB(db, trainer_id, start_date, end_date, time_slot || null, null);
      if (conflict) {
        const si = conflict.time_slot ? ' (' + conflict.time_slot + ')' : '';
        return res.status(409).json({ error: 'Trainer already assigned to "' + conflict.name + '" during this period' + si });
      }
      const shiftMsg = await checkTrainerShift(db, trainer_id, time_slot || null, null);
      if (shiftMsg) return res.status(400).json({ error: shiftMsg });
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
    const computedEnd = computeBatchEndDate(start_date, effSessions, schedulePattern, holidays);
    const finalEnd = computedEnd || end_date || null;
    const groupSize = schedule_mode === 'parallel' ? normalizeGroupSize(req.body.parallel_group_size) : null;
    const r = await db.prepare('INSERT INTO batches (name,course_id,mode,room,meet_link,start_date,end_date,trainer_id,center_id,total_sessions,time_slot,hours_per_day,days_per_week,schedule_pattern,schedule_mode,batch_code,parallel_group_size) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(name, course_id, mode||'offline', room||null, meet_link||null, start_date, finalEnd, trainer_id||null, center_id||null, effSessions||0, time_slot||null, hours_per_day||3, days_per_week, schedulePattern, schedule_mode === 'parallel' ? 'parallel' : 'sequential', finalCode, groupSize);
    if (coverIds) await saveBatchModules(r.lastInsertRowid, coverIds);
    await applyModuleStartOverrides(r.lastInsertRowid, req.body.module_starts, start_date);
    res.status(201).json({ id: r.lastInsertRowid, batch_code: finalCode, message: 'Batch created' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Per-field Edit vs Update enforcement (same model as Students/Leads/Trainers):
// changing a value that already exists needs "Edit Batches" (manage_batches);
// filling a field that was blank needs "Update Batches" (update_batches).
// Unchanged fields need no permission, so the blanket requirePerm guard is gone.
router.put('/:id', async (req, res) => {
  try {
    const { name, status, trainer_id, center_id, room, meet_link, start_date, end_date, time_slot, hours_per_day, total_sessions, schedule_mode, mode } = req.body;
    const schedulePatternInput = SCHEDULE_PATTERNS[req.body.schedule_pattern] ? req.body.schedule_pattern : undefined;
    const current = await db.prepare('SELECT * FROM batches WHERE id=?').get(req.params.id);
    if (!current) return res.status(404).json({ error: 'Batch not found' });
    const parallel_group_size = req.body.parallel_group_size !== undefined ? normalizeGroupSize(req.body.parallel_group_size) : undefined;
    const _fp = await checkFieldEdits(req.user.role, { edit: 'manage_batches', update: 'update_batches' }, current,
      { name, status, trainer_id, center_id, room, meet_link, start_date, end_date, time_slot, hours_per_day, schedule_pattern: schedulePatternInput, total_sessions, schedule_mode, mode, parallel_group_size });
    if (!_fp.ok) return res.status(403).json({ error: _fp.error });

    // Effective values after this edit (new value if supplied, else existing).
    const effStart = start_date || current.start_date;
    const effCenter = (center_id !== undefined && center_id !== null) ? center_id : current.center_id;
    const effSchedulePattern = schedulePatternInput || current.schedule_pattern || 'weekdays';
    // Only written to the row when the pattern itself changed — otherwise the
    // stored days_per_week (however it got there) is left alone.
    const days_per_week = schedulePatternInput ? daysPerWeekForPattern(schedulePatternInput) : null;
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
      // Same effective slot the conflict check just used, so the two agree on what
      // is being saved. Inert unless the batch carries its own trainer_id: today no
      // batch does (trainers are assigned per module), so this guards the
      // batch-level trainer path rather than changing any live edit.
      const effSlot = time_slot !== undefined ? (time_slot || null) : current.time_slot;
      const shiftMsg = await checkTrainerShift(db, trainer_id || current.trainer_id, effSlot, null);
      if (shiftMsg) return res.status(400).json({ error: shiftMsg });
    }

    // Recompute the end date so it always reflects the start date, session count,
    // weekly schedule, and the centre's public holidays — regardless of what the
    // client sent. Falls back to the client value only if we can't compute one.
    const holidays = await loadHolidaysForCenter(effCenter);
    const computedEnd = computeBatchEndDate(effStart, effSessions, effSchedulePattern, holidays);
    const finalEnd = computedEnd || end_date || null;

    await db.prepare('UPDATE batches SET name=COALESCE(?,name), status=COALESCE(?,status), trainer_id=COALESCE(?,trainer_id), center_id=COALESCE(?,center_id), room=COALESCE(?,room), meet_link=COALESCE(?,meet_link), start_date=COALESCE(?,start_date), end_date=COALESCE(?,end_date), time_slot=COALESCE(?,time_slot), hours_per_day=COALESCE(?,hours_per_day), days_per_week=COALESCE(?,days_per_week), schedule_pattern=COALESCE(?,schedule_pattern), total_sessions=COALESCE(?,total_sessions), schedule_mode=COALESCE(?,schedule_mode), mode=COALESCE(?,mode) WHERE id=?').run(name||null, status||null, trainer_id||null, center_id||null, room||null, meet_link||null, start_date||null, finalEnd, time_slot||null, hours_per_day||null, days_per_week, schedulePatternInput||null, sessionsToStore, (schedule_mode === 'parallel' || schedule_mode === 'sequential') ? schedule_mode : null, ['offline','online','hybrid'].includes(mode) ? mode : null, req.params.id);
    // An empty module_ids list from the edit form means "every module ticked", never
    // "unscope this batch" — the form locks the module list, so it cannot deliberately
    // widen scope. If rows already exist (e.g. a full-course batch that stores explicit
    // rows to carry per-module start dates), wiping them here would silently destroy
    // module status, uid and overrides — so an empty list leaves existing rows alone.
    if (coverIds && (coverIds.length ||
        !(await db.prepare('SELECT 1 FROM batch_modules WHERE batch_id=? LIMIT 1').get(req.params.id)))) {
      await saveBatchModules(req.params.id, coverIds);
    }
    // Setting a Module Start Date also moves that module's untaught classes onto it.
    // The outcome is reported back so a move the calendar could not accommodate is
    // visible on screen rather than silently leaving the old dates in place.
    const moduleStartNotes = await applyModuleStartOverrides(req.params.id, req.body.module_starts, effStart);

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

    // Re-read the end date: moving a module's classes can push it out past the value
    // computed from the session count, and the form must show what was actually stored.
    const saved = await db.prepare('SELECT end_date FROM batches WHERE id=?').get(req.params.id);
    res.json({
      message: 'Updated',
      end_date: (saved && saved.end_date) || finalEnd,
      module_start_notes: moduleStartNotes,
    });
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
      // A rebuild deletes every session and its attendance. Once anything has been
      // taught (a completed/conducted class or any attendance on record) that is
      // teaching history, not a plan — refuse to erase it. New modules are added
      // additively via POST /:id/modules, which never touches existing classes.
      const taught = await db.prepare(`SELECT 1 AS x FROM sessions
        WHERE batch_id=? AND (status IN ('completed','conducted')
          OR id IN (SELECT DISTINCT session_id FROM attendance WHERE session_id IS NOT NULL)) LIMIT 1`).get(req.params.id);
      if (taught) {
        return res.status(400).json({ error: 'This batch already has conducted classes or attendance records, so its sessions cannot be rebuilt — that would delete teaching history. Add new modules with "+ Schedule Now" instead; existing classes stay untouched.' });
      }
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
    const totalSessions = batch.total_sessions || 0;
    const targetDows = patternDows(batch.schedule_pattern);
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

    // Modules are scheduled only when they are ready — i.e. the admin has assigned a
    // trainer to them. When the batch has per-module trainer assignments, any covered
    // module WITHOUT one stays out of the schedule entirely (it keeps null dates and
    // shows in the Not Yet Scheduled list, to be added later via "+ Schedule Now").
    // Previously every covered module was auto-queued after the assigned ones, at the
    // full batch window, with no trainer — phantom classes nobody planned.
    // A batch with no assignments at all (flat Mode B / legacy) keeps the old
    // behaviour: everything covered is scheduled with the batch-level defaults.
    const readyModules = overrides.length ? modules.filter(m => overrideByModule[m.id]) : modules;

    // Admin-chosen "start no earlier than" dates from the New Batch form. Both modes
    // honour them: parallel keeps the module out of a lane until its date, sequential
    // leaves gap days before it. Stored apart from batch_modules.start_date so the
    // post-generation date sync below never overwrites the admin's intent.
    const startOverrides = {};
    for (const r of await db.prepare('SELECT module_id, start_date_override FROM batch_modules WHERE batch_id=? AND start_date_override IS NOT NULL').all(req.params.id)) {
      startOverrides[r.module_id] = r.start_date_override;
    }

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

    // Map module_id → batch_modules.id so every generated session points at its exact
    // batch-module row (batch_module_id NULL = flat Mode B batch / unscoped course).
    const bmRows = await db.prepare('SELECT id, module_id FROM batch_modules WHERE batch_id=?').all(req.params.id);
    const bmIdByModule = {};
    for (const r of bmRows) bmIdByModule[r.module_id] = r.id;
    const rawInsert = db.prepare('INSERT INTO sessions (batch_id, session_number, date, status, trainer_id, module_id, batch_module_id, planned_topic, start_time, end_time, room) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    const insert = { run: (batchId, sn, date, status, trainerId, moduleId, topic, st, et, room) =>
      rawInsert.run(batchId, sn, date, status, trainerId, moduleId, moduleId ? (bmIdByModule[moduleId] || null) : null, topic, st, et, room) };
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

    if (scheduleMode === 'parallel' && readyModules.length > 0) {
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
      const groupSize = Math.max(2, Number(batch.parallel_group_size) || readyModules.length);
      const concurrency = Math.min(groupSize, readyModules.length);

      const tracks = readyModules.map(m => {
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
        return { module: m, neededDays: days, days: cappedDays, done: 0, slot: (o && o.time_slot) || batch.time_slot || null, notBefore: startOverrides[m.id] || null };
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
          // A queued module may not enter a lane before its admin-set start date.
          const next = queue.findIndex(t => (!t.notBefore || t.notBefore <= ds) && !active.some(a => clashes(a.slot, t.slot)));
          if (next === -1) break; // everything left clashes with today's lanes or starts later
          active.push(queue.splice(next, 1)[0]);
        }
        // Nothing running today but modules still queued means they are all waiting on
        // a later start date — skip this day instead of ending the whole schedule.
        if (!active.length) { if (queue.length) continue; break; }
        for (const tr of active) {
          const topicText = topicsForDay(tr.module.topics, tr.done, tr.days);
          tr.done++;
          const [st, et] = moduleSlot(tr.module.id);
          await insert.run(req.params.id, sn++, ds, 'scheduled', moduleTrainer(tr.module.id), tr.module.id, topicText, st, et, moduleRoom(tr.module.id));
          created++;
          if (created >= 600) break outer;
        }
      }
    } else if (readyModules.some(m => startOverrides[m.id])) {
      // Sequential with admin-set module start dates: the proportional topic split
      // below has no notion of "module X begins on date D", so this path chains the
      // modules day-exactly instead — each module gets ceil(content hours ÷ hours/day)
      // consecutive class days, and one with an override waits (leaving gap days)
      // until the first working day on/after its date. Syllabus order is kept, so an
      // override can only push a module later, never reorder or overlap them.
      const hpd = Number(batch.hours_per_day) || 3;
      let sn = 1, idx = 0;
      const shortChanged = [];
      outerSeq:
      for (const m of readyModules) {
        const content = (Number(m.no_of_sessions) || m.topics.length || 1) * (Number(m.hours_per_session) || 1);
        const days = Math.max(1, Math.ceil(content / hpd));
        const nb = startOverrides[m.id];
        if (nb) while (idx < workingDays.length && workingDays[idx] < nb) idx++;
        let got = 0;
        for (let i = 0; i < days && idx < workingDays.length; i++, idx++) {
          const [st, et] = moduleSlot(m.id);
          await insert.run(req.params.id, sn++, workingDays[idx], 'scheduled', moduleTrainer(m.id), m.id, topicsForDay(m.topics, i, days), st, et, moduleRoom(m.id));
          created++; got++;
          if (created >= 600) break outerSeq;
        }
        if (got < days) shortChanged.push(m.title + ' (' + got + '/' + days + ' days)');
      }
      // Gap days spent waiting for a module's start date eat into the batch window,
      // so the tail can run out of room. Say exactly which modules came up short.
      if (shortChanged.length) {
        genWarning = 'The chosen module start dates leave too few working days before the batch end date — short-changed: '
          + shortChanged.join(', ') + '. Extend the batch end date and regenerate for the full schedule.';
      }
    } else {
      // Sequential: one session per working day, modules one after another in
      // syllabus order; each session carries its module's own slot and trainer.
      const count = Math.min(totalSessions || workingDays.length, workingDays.length, 600);
      const topicRows = []; // { title, module_id }
      for (const m of readyModules) for (const t of m.topics) topicRows.push({ title: t, module_id: m.id });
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
    // Regeneration rewrote the schedule, so per-module planned dates follow it.
    if (created > 0) await db.prepare(`UPDATE batch_modules bm SET start_date = s.mn, end_date = s.mx FROM (
      SELECT batch_module_id, MIN(date) mn, MAX(date) mx FROM sessions
      WHERE batch_id=? AND status NOT IN ('suspended','cancelled') AND batch_module_id IS NOT NULL
      GROUP BY batch_module_id) s WHERE s.batch_module_id = bm.id`).run(req.params.id);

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

    const byDay = patternDows(batch.schedule_pattern).map(d => RRULE_DAY_CODES[d]).join(',');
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
// Exported so the module-start re-walk can be exercised on its own (same pattern as
// sessions.js exporting suspendAndShift).
module.exports.rescheduleModuleToStartDate = rescheduleModuleToStartDate;

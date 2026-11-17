// Class Days pattern -> which weekdays (JS getDay(): 0=Sun..6=Sat) a batch runs on.
// Single source of truth, shared by batches.js and sessions.js, so session
// generation, end-date calc, and the suspend/shift-forward flow all agree on
// which days count as class days for a batch. batches.days_per_week is kept
// only as a derived count, for any older reader that just wants a number.
const SCHEDULE_PATTERNS = {
  weekdays: [1, 2, 3, 4, 5],
  mon_sat: [1, 2, 3, 4, 5, 6],
  saturday: [6],
  sunday: [0],
  weekend: [0, 6],
};

const SCHEDULE_PATTERN_LABELS = {
  weekdays: 'Mon–Fri',
  mon_sat: 'Mon–Sat',
  saturday: 'Saturday only',
  sunday: 'Sunday only',
  weekend: 'Sat & Sun',
};

function patternDows(pattern) {
  return SCHEDULE_PATTERNS[pattern] || SCHEDULE_PATTERNS.weekdays;
}

function daysPerWeekForPattern(pattern) {
  return patternDows(pattern).length;
}

module.exports = { SCHEDULE_PATTERNS, SCHEDULE_PATTERN_LABELS, patternDows, daysPerWeekForPattern };

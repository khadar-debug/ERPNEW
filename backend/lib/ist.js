// Indian Standard Time helpers.
//
// The trap this module exists to close: `new Date().toISOString()` ALWAYS returns
// UTC, no matter what the server's clock or process.env.TZ is set to. So the very
// common idiom
//
//     const today = new Date().toISOString().slice(0, 10);
//
// silently means "today in London", not "today in Bengaluru". Between 00:00 and
// 05:30 IST it yields YESTERDAY's date, so anything scoped to "today" — today's fee
// collections, today's attendance, this month's revenue — reported the wrong day for
// five and a half hours out of every twenty-four.
//
// These helpers name the timezone explicitly rather than relying on process.env.TZ,
// so they give the same answer on a laptop, on an EC2 box set to UTC, and inside a
// container with no TZ configured at all.
//
// Formats match what the database stores, so the return values can be compared
// directly against the TEXT date/timestamp columns:
//   todayIST() -> '2026-08-04'            (business date columns: due_date, paid_date, ...)
//   monthIST() -> '2026-08'               (for `LIKE month || '%'` style month filters)
//   nowIST()   -> '2026-08-04 12:04:11'   (machine timestamp columns: created_at, ...)

const IST = 'Asia/Kolkata';

// 'en-CA' formats as YYYY-MM-DD, which is exactly the stored format. Using
// formatToParts instead would be more defensive but far less readable, and this
// locale's ISO-style output is stable across Node versions.
const dateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit',
});

const timeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

/** Today's date in India as 'YYYY-MM-DD'. Pass a Date to convert that instant instead. */
function todayIST(when) {
  return dateFmt.format(when || new Date());
}

/** The current month in India as 'YYYY-MM'. */
function monthIST(when) {
  return todayIST(when).slice(0, 7);
}

/** The current moment in India as 'YYYY-MM-DD HH:MM:SS', matching the stored format. */
function nowIST(when) {
  const d = when || new Date();
  // en-GB with hour12:false can render midnight as '24:00:00'; normalise it to '00'
  // so the string always sorts and compares correctly against stored timestamps.
  const t = timeFmt.format(d).replace(/^24:/, '00:');
  return todayIST(d) + ' ' + t;
}

/** Shift a 'YYYY-MM-DD' string by whole days, staying in India time. */
function addDaysIST(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

/** Whole calendar days from 'YYYY-MM-DD' `from` to `to` (to − from); negative if `to` is earlier. */
function daysBetweenIST(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
}

module.exports = { IST, todayIST, monthIST, nowIST, addDaysIST, daysBetweenIST };

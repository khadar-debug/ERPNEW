/**
 * Formatting helpers.
 *
 * Ported from the helpers in public/index.html so a migrated screen renders
 * numbers and dates identically to the legacy one sitting next to it. If you
 * change rounding or locale here you change it for the whole app — check the
 * legacy behaviour first.
 */

/** Mirrors fmt() in index.html: '₹' + Number(n||0).toLocaleString('en-IN'). */
export function inr(n: number | string | null | undefined): string {
  return '₹' + Number(n || 0).toLocaleString('en-IN');
}

/** Same as inr() but without the symbol, for table columns that head with ₹. */
export function num(n: number | string | null | undefined): string {
  return Number(n || 0).toLocaleString('en-IN');
}

/**
 * The backend stores timestamps as TEXT in 'YYYY-MM-DD HH:MM:SS' (see the
 * created_at defaults in database.js). That is NOT ISO-8601 — Safari refuses
 * to parse it and returns Invalid Date. Normalising the space to 'T' is what
 * makes these strings safe to hand to Date().
 */
export function parseDbDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const iso = value.includes('T') ? value : value.replace(' ', 'T');
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 27 Jul 2026 */
export function date(value: string | null | undefined): string {
  const d = parseDbDate(value);
  if (!d) return '—';
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/** 27 Jul 2026, 06:04 */
export function dateTime(value: string | null | undefined): string {
  const d = parseDbDate(value);
  if (!d) return '—';
  return (
    d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) +
    ', ' +
    d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })
  );
}

/** YYYY-MM-DD — the format every date filter on the API expects. */
export function dateInput(value: Date | string | null | undefined): string {
  const d = value instanceof Date ? value : parseDbDate(value);
  if (!d) return '';
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** "3 days ago" / "in 2 hours". Falls back to an absolute date past a month. */
export function relative(value: string | null | undefined): string {
  const d = parseDbDate(value);
  if (!d) return '—';
  const diffMs = d.getTime() - Date.now();
  const abs = Math.abs(diffMs);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['minute', 60_000],
    ['hour', 3_600_000],
    ['day', 86_400_000],
    ['week', 604_800_000],
  ];
  if (abs > 2_592_000_000) return date(value);
  const rtf = new Intl.RelativeTimeFormat('en-IN', { numeric: 'auto' });
  let chosen: [Intl.RelativeTimeFormatUnit, number] = ['minute', 60_000];
  for (const u of units) if (abs >= u[1]) chosen = u;
  return rtf.format(Math.round(diffMs / chosen[1]), chosen[0]);
}

/** Truncate for table cells, preserving whole words where it can. */
export function truncate(s: string | null | undefined, max = 60): string {
  const v = String(s ?? '');
  if (v.length <= max) return v;
  const cut = v.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut) + '…';
}

/** '—' for anything empty, so tables never render a blank cell. */
export function dash(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—';
  return String(v);
}

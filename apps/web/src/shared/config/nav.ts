/**
 * Navigation and page access.
 *
 * Ported from the ROLES map in public/index.html. This is DISPLAY gating only
 * — it decides which links a user sees. Every endpoint is still authorised on
 * the server (middleware/perm.js), and that remains the real boundary. Never
 * treat this file as a security control.
 *
 * `migrated: true` means the page lives in apps/web and routes to /app/*.
 * Everything else still links out to the legacy shell. Flip the flag in the
 * same commit that ports the screen — that's the migration switch.
 */

export type Role = 'admin' | 'coordinator' | 'trainer' | 'student';

export interface NavEntry {
  /** Matches data-page in the legacy shell, so links stay stable. */
  id: string;
  label: string;
  /** Path within the new app, e.g. '/audit'. Only used when migrated. */
  path?: string;
  /** Path in the legacy shell, used until the screen is ported. */
  legacyPath: string;
  migrated: boolean;
  group: 'Operations' | 'People' | 'Finance' | 'Academics' | 'Admin';
}

export const NAV: NavEntry[] = [
  { id: 'dashboard',        label: 'Dashboard',        legacyPath: '/dashboard',        migrated: false, group: 'Operations' },
  { id: 'batches',          label: 'Batches',          legacyPath: '/batches',          migrated: false, group: 'Operations' },
  { id: 'sessions',         label: 'Sessions',         legacyPath: '/sessions',         migrated: false, group: 'Operations' },
  { id: 'attendance',       label: 'Attendance',       legacyPath: '/attendance',       migrated: false, group: 'Operations' },
  { id: 'qr',               label: 'QR Check-in',      legacyPath: '/qr',               migrated: false, group: 'Operations' },

  { id: 'students',         label: 'Students',         legacyPath: '/students',         migrated: false, group: 'People' },
  { id: 'leads',            label: 'Leads',            legacyPath: '/leads',            migrated: false, group: 'People' },
  { id: 'admissions',       label: 'Admissions',       legacyPath: '/admissions',       migrated: false, group: 'People' },
  { id: 'trainers',         label: 'Trainers',         legacyPath: '/trainers',         migrated: false, group: 'People' },
  { id: 'trainer-schedule', label: 'Trainer Schedule', legacyPath: '/trainer-schedule', migrated: false, group: 'People' },
  { id: 'leaves',           label: 'Leaves',           legacyPath: '/leaves', path: '/leaves', migrated: true, group: 'People' },

  { id: 'fees',             label: 'Fees',             legacyPath: '/fees',             migrated: false, group: 'Finance' },
  { id: 'myfees',           label: 'My Fees',          legacyPath: '/myfees',           migrated: false, group: 'Finance' },
  { id: 'revenue',          label: 'Revenue',          legacyPath: '/revenue',          migrated: false, group: 'Finance' },

  { id: 'syllabus',         label: 'Syllabus',         legacyPath: '/syllabus',         migrated: false, group: 'Academics' },
  { id: 'assessments',      label: 'Assessments',      legacyPath: '/assessments',      migrated: false, group: 'Academics' },
  { id: 'certificates',     label: 'Certificates',     legacyPath: '/certificates',     migrated: false, group: 'Academics' },

  { id: 'mis',              label: 'MIS / Reports',    legacyPath: '/mis',              migrated: false, group: 'Admin' },
  { id: 'tickets',          label: 'Tickets',          legacyPath: '/tickets',          migrated: false, group: 'Admin' },
  { id: 'settings',         label: 'Settings',         legacyPath: '/settings',         migrated: false, group: 'Admin' },
  { id: 'audit',            label: 'Audit Log',        legacyPath: '/audit', path: '/audit', migrated: true, group: 'Admin' },
];

/**
 * Which pages each role may see. Copied verbatim from ROLES in index.html.
 * 'all' means every page — admin.
 */
export const ROLE_PAGES: Record<Role, 'all' | string[]> = {
  admin: 'all',
  coordinator: ['dashboard','batches','attendance','sessions','leaves','students','leads','admissions','mis'],
  trainer: ['dashboard','batches','attendance','sessions','syllabus','assessments','leaves'],
  student: ['dashboard','attendance','assessments','certificates','leaves','qr','myfees'],
};

/** Human labels for roles, matching the legacy ROLES map. */
export const ROLE_LABELS: Record<Role, string> = {
  admin: 'CEO',
  coordinator: 'HO Manager',
  trainer: 'Trainer',
  student: 'Student',
};

export function canSeePage(role: string | null | undefined, pageId: string): boolean {
  if (!role) return false;
  const allowed = ROLE_PAGES[role as Role];
  // An unknown/custom role gets nothing from this map. The server still
  // decides what it can actually do; we just don't guess at its menu.
  if (!allowed) return false;
  return allowed === 'all' || allowed.includes(pageId);
}

export function navForRole(role: string | null | undefined): NavEntry[] {
  return NAV.filter((n) => canSeePage(role, n.id));
}

/** Nav grouped for rendering, preserving the declaration order above. */
export function groupedNavForRole(
  role: string | null | undefined,
): { group: NavEntry['group']; items: NavEntry[] }[] {
  const out: { group: NavEntry['group']; items: NavEntry[] }[] = [];
  for (const item of navForRole(role)) {
    const last = out[out.length - 1];
    if (last && last.group === item.group) last.items.push(item);
    else out.push({ group: item.group, items: [item] });
  }
  return out;
}

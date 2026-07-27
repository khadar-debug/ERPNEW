/**
 * Session storage.
 *
 * CRITICAL: these localStorage keys are the exact keys public/index.html uses
 * (see index.html:5458-5462). During migration the old and new app run
 * side-by-side on the same origin, so a user who signs in on a legacy screen
 * must stay signed in when they cross into a migrated one, and vice versa.
 *
 * Do not rename these keys until index.html is deleted.
 */
export const SESSION_KEYS = {
  token: 'erp_token',
  role: 'erp_role',
  name: 'erp_name',
  email: 'erp_email',
  user: 'erp_user',
} as const;

export interface CurrentUser {
  id: number;
  name: string;
  email: string;
  role: string;
  must_change_password?: boolean;
  [key: string]: unknown;
}

export function getToken(): string | null {
  return localStorage.getItem(SESSION_KEYS.token);
}

export function setToken(token: string): void {
  localStorage.setItem(SESSION_KEYS.token, token);
}

export function getRole(): string | null {
  return localStorage.getItem(SESSION_KEYS.role);
}

export function getCurrentUser(): CurrentUser | null {
  try {
    const raw = localStorage.getItem(SESSION_KEYS.user);
    return raw ? (JSON.parse(raw) as CurrentUser) : null;
  } catch {
    // Matches the legacy behaviour: a corrupt blob is treated as "no user"
    // rather than crashing the app shell.
    return null;
  }
}

/** Mirrors doLogin() in index.html:5457-5463 so both apps write identical state. */
export function persistSession(token: string, user: CurrentUser, email: string): void {
  localStorage.setItem(SESSION_KEYS.token, token);
  localStorage.setItem(SESSION_KEYS.role, user.role);
  localStorage.setItem(SESSION_KEYS.name, user.name);
  localStorage.setItem(SESSION_KEYS.email, email);
  localStorage.setItem(SESSION_KEYS.user, JSON.stringify(user));
}

/**
 * Mirrors doLogout() in index.html:5549-5556, with one deliberate difference:
 * the legacy version removes token/role/name/email but leaves `erp_user`
 * behind. Nothing reads erp_user without a token first, so clearing it is
 * unobservable — and leaving a signed-out user's profile in storage is not
 * a behaviour worth preserving.
 */
export function clearSession(): void {
  localStorage.removeItem(SESSION_KEYS.token);
  localStorage.removeItem(SESSION_KEYS.role);
  localStorage.removeItem(SESSION_KEYS.name);
  localStorage.removeItem(SESSION_KEYS.email);
  localStorage.removeItem(SESSION_KEYS.user);
}

export function isAuthenticated(): boolean {
  return Boolean(getToken());
}

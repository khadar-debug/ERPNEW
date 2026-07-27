/**
 * API client.
 *
 * This is a VERBATIM port of the api() helper in public/index.html:6121-6153.
 * The 401 -> refresh -> retry -> logout sequence is subtle and load-bearing:
 * every screen in the legacy app depends on it, including the edge case where
 * the refresh call itself throws rather than returning a non-ok response.
 *
 * Do not "clean this up". If behaviour needs to change, change it in both
 * places in the same commit, or not at all.
 */
import { clearSession, getToken, setToken } from './session';

/** Matches `const API = '/api'` at index.html:6093. */
export const API_BASE = '/api';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Called when the session is unrecoverable. The legacy app calls doLogout(),
 * which clears storage and re-renders the login screen. During migration the
 * login screen still lives in public/index.html, so we send the user there —
 * a full navigation, which also guarantees all cached query state is dropped
 * the way rebuilding the DOM did.
 *
 * /login (not /) on purpose: "/" is the public marketing landing page
 * (server.js:184). /login falls through to the SPA shell, which with no token
 * renders the login screen — the same thing doLogout() showed in place.
 */
let onSessionExpired: () => void = () => {
  window.location.assign('/login');
};

export function setSessionExpiredHandler(handler: () => void): void {
  onSessionExpired = handler;
}

function doLogout(): void {
  clearSession();
  onSessionExpired();
}

export async function api<T = unknown>(
  method: HttpMethod,
  path: string,
  body?: unknown,
): Promise<T> {
  const token = getToken();

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = 'Bearer ' + token;

  const opts: RequestInit = { method, headers };
  if (body) opts.body = JSON.stringify(body);

  let r = await fetch(API_BASE + path, opts);

  // Auto-refresh on 401: try once with a fresh token, then logout if that also fails.
  if (r.status === 401 && token) {
    try {
      const ref = await fetch(API_BASE + '/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
        },
      });
      if (ref.ok) {
        const data = (await ref.json()) as { token: string };
        setToken(data.token);
        headers['Authorization'] = 'Bearer ' + data.token;
        r = await fetch(API_BASE + path, opts);
      } else {
        doLogout();
        throw new Error('Session expired. Please log in again.');
      }
    } catch (refErr) {
      const message = refErr instanceof Error ? refErr.message : String(refErr);
      if (message.includes('Session expired')) throw refErr;
      doLogout();
      throw new Error('Session expired. Please log in again.');
    }
  }

  if (!r.ok) {
    const e = (await r.json().catch(() => ({ error: r.statusText }))) as {
      error?: string;
    };
    throw new Error(e.error || r.statusText);
  }

  return r.json() as Promise<T>;
}

/** Convenience wrappers. Thin on purpose — api() stays the single code path. */
export const apiClient = {
  get: <T = unknown>(path: string) => api<T>('GET', path),
  post: <T = unknown>(path: string, body?: unknown) => api<T>('POST', path, body),
  put: <T = unknown>(path: string, body?: unknown) => api<T>('PUT', path, body),
  patch: <T = unknown>(path: string, body?: unknown) => api<T>('PATCH', path, body),
  delete: <T = unknown>(path: string, body?: unknown) => api<T>('DELETE', path, body),
};

/**
 * Query-string builder matching the legacy pattern of appending only the
 * params that have values. Empty strings, null and undefined are dropped,
 * which is what the hand-written template literals in index.html did.
 */
export function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** Public surface of the api module. Nothing else may call fetch (see .eslintrc.cjs). */
export { api, apiClient, qs, API_BASE, setSessionExpiredHandler } from './client';
export type { HttpMethod } from './client';
export {
  SESSION_KEYS,
  getToken,
  setToken,
  getRole,
  getCurrentUser,
  persistSession,
  clearSession,
  isAuthenticated,
} from './session';
export type { CurrentUser } from './session';
export { downloadFile, openFile } from './download';

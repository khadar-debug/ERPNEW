/**
 * Public surface of the audit feature. Other features may import from here
 * and nowhere else — .eslintrc.cjs enforces that.
 */
export { default as AuditLogPage } from './pages/AuditLogPage';
export type { AuditRow, AuditFilters, AuditResponse } from './api/auditApi';

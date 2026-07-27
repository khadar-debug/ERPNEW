import { apiClient, qs } from '@shared/api';

/** Mirrors the audit_logs table (database.js:213-224). created_at is TEXT. */
export interface AuditRow {
  id: number;
  user_id: number | null;
  user_email: string | null;
  user_role: string | null;
  action: string;
  resource: string | null;
  resource_id: string | null;
  ip: string | null;
  details: string | null;
  created_at: string;
}

export interface AuditResponse {
  total: number;
  rows: AuditRow[];
}

export interface AuditFilters {
  limit?: number;
  offset?: number;
  user_id?: string;
  resource?: string;
  action?: string;
  /** YYYY-MM-DD, inclusive. Anything else is ignored by the server. */
  start?: string;
  end?: string;
}

/**
 * GET /api/audit — routes/audit.js.
 * Server caps limit at 500 and defaults it to 50; we send it explicitly.
 */
export function fetchAuditLogs(filters: AuditFilters) {
  return apiClient.get<AuditResponse>(`/audit${qs({ ...filters })}`);
}

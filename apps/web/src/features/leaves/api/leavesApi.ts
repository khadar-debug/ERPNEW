import { apiClient, qs } from '@shared/api';

/**
 * routes/leaves.js
 *
 * Note the response shape: GET /leaves returns a BARE ARRAY, not the
 * { total, rows } envelope the audit and student endpoints use. There is no
 * limit/offset — the server returns every matching row. Don't add pagination
 * controls here expecting the server to honour them.
 */

export type LeaveStatus = 'pending' | 'approved' | 'rejected';
export type LeaveType = 'short' | 'long';
export type ApplicantType = 'student' | 'trainer';

export interface Leave {
  id: number;
  applicant_id: number;
  applicant_type: ApplicantType;
  /** Joined from users.name by the endpoint. */
  applicant_name: string | null;
  leave_type: LeaveType;
  /** 'YYYY-MM-DD' */
  start_date: string;
  /** 'YYYY-MM-DD' */
  end_date: string;
  reason: string | null;
  status: LeaveStatus;
  rejection_reason: string | null;
  approved_by: number | null;
  substitute_trainer_id: number | null;
  substitute_trainer_id_online: number | null;
  /** TEXT 'YYYY-MM-DD HH:MM:SS' */
  applied_at: string;
  /** TEXT 'YYYY-MM-DD HH:MM:SS'. Null until the leave is acted on. */
  updated_at: string | null;
}

export interface ApplyLeaveInput {
  leave_type: LeaveType;
  start_date: string;
  end_date: string;
  reason: string;
  applicant_type?: ApplicantType;
}

/** Server scopes this by role: a trainer or student only ever sees their own. */
export function fetchLeaves(status?: LeaveStatus) {
  return apiClient.get<Leave[]>(`/leaves${qs({ status })}`);
}

export function applyLeave(input: ApplyLeaveInput) {
  return apiClient.post<{ id: number; message: string }>('/leaves', input);
}

/**
 * substitute_trainer_id is optional — the legacy screen allowed approving a
 * trainer's leave with no substitute chosen, and so do we.
 */
export function approveLeave(id: number, substitute_trainer_id?: number) {
  return apiClient.put<{ message: string }>(
    `/leaves/${id}/approve`,
    substitute_trainer_id ? { substitute_trainer_id } : {},
  );
}

/**
 * The API accepts a `reason`, and stores 'Rejected by coordinator' when none
 * is given. The legacy UI never sent one — it built a rejection modal and then
 * called the API without wiring it up, so every rejection in your database
 * carries the default string. We do send it, which means rejections from this
 * screen finally explain themselves.
 */
export function rejectLeave(id: number, reason?: string) {
  return apiClient.put<{ message: string }>(
    `/leaves/${id}/reject`,
    reason?.trim() ? { reason: reason.trim() } : {},
  );
}

/** Inclusive day count, matching the legacy duration calculation. */
export function leaveDays(leave: Pick<Leave, 'start_date' | 'end_date'>): number {
  const start = new Date(leave.start_date + 'T00:00:00');
  const end = new Date(leave.end_date + 'T00:00:00');
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return 0;
  return Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1;
}

/**
 * Leaves — migrated.
 *
 * Covers the applicant view (apply, see your own history) and the approver
 * view (pending queue, approve, reject with a reason).
 *
 * NOT PORTED YET — substitute trainer assignment. When a coordinator approves
 * a TRAINER's leave, the legacy screen offered a per-batch dropdown of
 * substitute trainers, filtered by capacity, centre match, time-slot conflict
 * and shift hours. That filtering is a real safety feature, and reimplementing
 * it from a guess risks assigning a substitute who is double-booked, so it
 * needs porting deliberately against routes/trainers.js. Approving without a
 * substitute is a valid API call and always was, so nothing is broken — but
 * until this lands, use the legacy screen when a trainer's leave needs cover.
 */
export { default as LeavesPage } from './pages/LeavesPage';
export type { Leave, LeaveStatus, LeaveType, ApplicantType } from './api/leavesApi';

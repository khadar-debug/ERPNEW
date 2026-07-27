/**
 * Approvals — NOT YET MIGRATED.
 *
 * Note this is not a top-level page. In the legacy shell it is a tab inside
 * Settings (#settings-approvals, public/index.html L1806), so there is no
 * entry for it in shared/config/nav.ts and adding one would put a link in the
 * sidebar that the legacy app never had.
 *
 * Two ways to migrate it, decide before starting:
 *   a) keep it a tab — settings/ imports ApprovalsPanel from this index.ts,
 *      and this feature never owns a route;
 *   b) promote it to its own route — then it needs a nav entry, a role list,
 *      and the Settings tab has to be removed in the same commit.
 *
 * (a) is the smaller change and preserves what users already know.
 *
 * Backend: routes/approvals.js (78 lines), approval_requests table, and the
 * escalation ladder in middleware/ticket-ladder.js.
 *
 * Shape every feature follows:
 *   api/         one file per resource; calls apiClient, returns typed data
 *   components/  pieces used only by this feature
 *   pages/       one file per route, default-exported for lazy loading
 *   hooks/       feature-specific hooks (queries, mutations, form state)
 *   index.ts     the ONLY thing other code may import from
 */
export {};

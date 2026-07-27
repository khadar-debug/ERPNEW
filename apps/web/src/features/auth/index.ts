/**
 * Auth — NOT YET MIGRATED.
 *
 * Unlike every other feature, this one has no nav entry: it is the screens
 * that wrap the app rather than one of its pages. In public/index.html these
 * are the login card (L18), the forced password-change card shown when
 * must_change_password is set (showForcedPwdChange, L5509), and My Profile
 * with photo and document upload (L6264+).
 *
 * Session handling is already ported and is NOT duplicated here — token
 * storage lives in @shared/api/session and the fetch wrapper in
 * @shared/api/client. Both shells read the same localStorage key, which is
 * what lets a user cross between a legacy screen and a migrated one without
 * logging in again. Do not add a second token store in this folder.
 *
 * Migrate this before the other features. RequireAuth currently bounces an
 * unauthenticated user out to the legacy shell to sign in; once LoginPage
 * lands here, /app becomes able to stand on its own.
 *
 * Backend: routes/auth.js (248 lines) — login, change-password, profile
 * photo (PHOTO_DIR), profile documents (DOC_DIR).
 *
 * Shape every feature follows:
 *   api/         one file per resource; calls apiClient, returns typed data
 *   components/  pieces used only by this feature
 *   pages/       one file per route, default-exported for lazy loading
 *   hooks/       feature-specific hooks (queries, mutations, form state)
 *   index.ts     the ONLY thing other code may import from
 */
export {};

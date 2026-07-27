/**
 * Certificates — NOT YET MIGRATED.
 *
 * This screen still lives in public/index.html. The folder exists so the
 * structure is visible and the destination is unambiguous.
 *
 * Shape every feature follows:
 *   api/         one file per resource; calls apiClient, returns typed data
 *   components/  pieces used only by this feature
 *   pages/       one file per route, default-exported for lazy loading
 *   hooks/       feature-specific hooks (queries, mutations, form state)
 *   index.ts     the ONLY thing other code may import from
 *
 * To migrate: build the page, export it here, then set migrated: true for
 * 'certificates' in shared/config/nav.ts. That flag is the whole switch.
 */
export {};

import { lazy, Suspense } from 'react';
import type { ReactNode } from 'react';
import { createBrowserRouter, Navigate } from 'react-router-dom';
import { AppShell } from './layout/AppShell';
import { RequireAuth } from './RequireAuth';

// Lazy per route. Combined with manualChunks in vite.config.ts this is what
// replaces the 1.1 MB first paint: a user who opens one screen downloads the
// shell plus that feature's chunk, and nothing else.
//
// Imports go through each feature's index.ts, not at its internals — the same
// rule the linter enforces for every other consumer.
const AuditLogPage = lazy(() =>
  import('@features/audit').then((m) => ({ default: m.AuditLogPage })),
);
const LeavesPage = lazy(() =>
  import('@features/leaves').then((m) => ({ default: m.LeavesPage })),
);

function Loading() {
  return <div className="muted">Loading…</div>;
}

/** Every routed page gets the same guard + suspense treatment. */
function page(element: ReactNode, roles?: string[]) {
  return (
    <RequireAuth roles={roles}>
      <Suspense fallback={<Loading />}>{element}</Suspense>
    </RequireAuth>
  );
}

export const router = createBrowserRouter(
  [
    {
      path: '/',
      element: <AppShell />,
      children: [
        { index: true, element: <Navigate to="/leaves" replace /> },
        { path: 'audit', element: page(<AuditLogPage />, ['admin']) },
        // No roles list: the server scopes /leaves by role, and every role can
        // legitimately open this screen — applicants see their own rows,
        // approvers see the queue.
        { path: 'leaves', element: page(<LeavesPage />) },
        // Unknown /app/* path: hand back to the monolith rather than showing
        // a 404 the legacy app would never have shown.
        { path: '*', element: <Navigate to="/leaves" replace /> },
      ],
    },
  ],
  // Matches base: '/app/' in vite.config.ts and the server fallthrough.
  { basename: '/app' },
);

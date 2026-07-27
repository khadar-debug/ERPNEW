import type { ReactNode } from 'react';
import { getCurrentUser, isAuthenticated } from '@shared/api';

/**
 * Route guard.
 *
 * Deliberately does NOT render a login form. Login still lives in
 * public/index.html and is the single place credentials are entered during
 * migration — two login screens would be two things to keep in sync. An
 * unauthenticated visit to /app/* bounces to the legacy shell, which shows
 * its own login and writes the same localStorage keys we read.
 */
export function RequireAuth({
  children,
  roles,
}: {
  children: ReactNode;
  roles?: string[];
}) {
  if (!isAuthenticated()) {
    // "/" is the marketing landing page; /login falls through to the SPA shell.
    window.location.replace('/login');
    return null;
  }

  if (roles && roles.length > 0) {
    const role = getCurrentUser()?.role ?? '';
    if (!roles.includes(role)) {
      return (
        <div className="card">
          <div className="error-box">
            You do not have permission to view this page.
          </div>
        </div>
      );
    }
  }

  return <>{children}</>;
}

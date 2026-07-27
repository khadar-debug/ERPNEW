import { Outlet } from 'react-router-dom';
import { ErrorBoundary } from '@shared/ui';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';

export function AppShell() {
  return (
    <>
      <Sidebar />
      <Topbar />
      <main className="shell-main">
        {/* Scoped to the routed page: a crash here leaves the sidebar and
            topbar intact, so the user can still navigate away. */}
        <ErrorBoundary>
          <Outlet />
        </ErrorBoundary>
      </main>
    </>
  );
}

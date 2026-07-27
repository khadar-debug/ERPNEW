import { clearSession, getCurrentUser } from '@shared/api';
import { Button } from '@shared/ui';

export function Topbar() {
  const user = getCurrentUser();

  function logout() {
    clearSession();
    // "/" is the public marketing landing page (server.js:184); /login falls
    // through to the legacy SPA shell, which renders the login screen.
    window.location.assign('/login');
  }

  return (
    <header className="shell-topbar">
      <div className="shell-title">Shana ERP</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span className="muted" style={{ fontSize: 13 }}>
          {user?.email ?? ''}
        </span>
        <Button size="sm" onClick={logout}>
          Sign out
        </Button>
      </div>
    </header>
  );
}

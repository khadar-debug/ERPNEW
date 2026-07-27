import { NavLink } from 'react-router-dom';
import { groupedNavForRole, ROLE_LABELS } from '@shared/config';
import type { NavEntry, Role } from '@shared/config';
import { getCurrentUser } from '@shared/api';

/**
 * One sidebar for the whole ERP, driven by shared/config/nav.ts.
 *
 * Migrated pages render as router links (no page load). Everything still in
 * public/index.html renders as a plain anchor, so the user gets the legacy
 * screen. From their side the menu looks like one app — which is the point of
 * the strangler-fig approach. Porting a screen means flipping `migrated` in
 * one file, not editing this component.
 */
function NavItem({ entry }: { entry: NavEntry }) {
  if (entry.migrated && entry.path) {
    return <NavLink to={entry.path}>{entry.label}</NavLink>;
  }
  return (
    <a href={entry.legacyPath} className="is-legacy">
      {entry.label}
    </a>
  );
}

export function Sidebar() {
  const user = getCurrentUser();
  const role = user?.role ?? null;
  const groups = groupedNavForRole(role);
  const roleLabel = role ? (ROLE_LABELS[role as Role] ?? role) : '';

  return (
    <aside className="shell-sidebar">
      <div className="shell-logo">
        <div className="logo-text">Shana ERP</div>
        <div className="logo-sub">Rooman Technologies</div>
      </div>

      <nav className="shell-nav">
        {groups.map((g) => (
          <div key={g.group} className="shell-nav-group">
            <div className="shell-nav-heading">{g.group}</div>
            {g.items.map((item) => (
              <NavItem key={item.id} entry={item} />
            ))}
          </div>
        ))}
      </nav>

      <div className="shell-footer">
        <div className="user-name">{user?.name ?? 'Signed out'}</div>
        <div>{roleLabel}</div>
      </div>
    </aside>
  );
}

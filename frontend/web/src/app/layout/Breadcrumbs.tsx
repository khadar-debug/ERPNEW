import { Link, useLocation } from 'react-router-dom';
import { NAV } from '@shared/config';

/**
 * Breadcrumb trail for the routed page.
 *
 * Labels come from NAV rather than from the URL segment, so a crumb always
 * reads the same as the sidebar link that leads to it ("MIS / Reports", not
 * "mis"). A segment with no NAV entry falls back to a title-cased version of
 * the path, which is what detail routes like /students/42 will hit.
 *
 * NOT WIRED INTO AppShell YET — deliberately. Only two screens are migrated
 * and both are single-level, so a trail of one crumb would be noise. Render
 * it from AppShell above <Outlet /> once the first nested route lands.
 */

function labelFor(segment: string, path: string): string {
  const entry = NAV.find((n) => n.path === path || n.id === segment);
  if (entry) return entry.label;
  // Numeric ids (/students/42) read better as the raw value than "42" title-cased.
  if (/^\d+$/.test(segment)) return `#${segment}`;
  return segment.charAt(0).toUpperCase() + segment.slice(1).replace(/-/g, ' ');
}

export function Breadcrumbs() {
  const { pathname } = useLocation();
  const segments = pathname.split('/').filter(Boolean);

  // Nothing useful to show at the root.
  if (segments.length === 0) return null;

  const crumbs = segments.map((segment, i) => ({
    label: labelFor(segment, '/' + segments.slice(0, i + 1).join('/')),
    to: '/' + segments.slice(0, i + 1).join('/'),
    isLast: i === segments.length - 1,
  }));

  return (
    <nav className="breadcrumbs" aria-label="Breadcrumb">
      <ol>
        {crumbs.map((crumb) => (
          <li key={crumb.to}>
            {crumb.isLast ? (
              // The current page is not a link, and is the accessible cue for
              // where the user is.
              <span aria-current="page">{crumb.label}</span>
            ) : (
              <Link to={crumb.to}>{crumb.label}</Link>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

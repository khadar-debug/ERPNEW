import type { CSSProperties, ReactNode } from 'react';

export function Card({
  children,
  padded = true,
  style,
  className = '',
}: {
  children: ReactNode;
  /** Turn off for tables, which bring their own cell padding. */
  padded?: boolean;
  style?: CSSProperties;
  className?: string;
}) {
  return (
    <div
      className={`card ${className}`.trim()}
      style={{ ...(padded ? null : { padding: 0 }), ...style }}
    >
      {children}
    </div>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  /** Buttons rendered on the right, e.g. "Add student", "Export". */
  actions?: ReactNode;
}) {
  return (
    <div className="page-header">
      <div>
        <h1 className="page-title">{title}</h1>
        {subtitle && <div className="page-subtitle muted">{subtitle}</div>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

/** A row of filter controls above a table. */
export function Toolbar({ children }: { children: ReactNode }) {
  return <div className="toolbar">{children}</div>;
}

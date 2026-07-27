import type { ReactNode } from 'react';

/**
 * The workhorse. Nearly every screen in this ERP is a filtered, paginated
 * table, so the loading / empty / error states live here once instead of
 * being re-hand-rolled per screen (which is how the legacy app ended up with
 * a dozen slightly different "No records found" messages).
 */
export interface Column<T> {
  key: string;
  header: ReactNode;
  /** Cell renderer. Return a string, or any node for badges/buttons. */
  cell: (row: T, index: number) => ReactNode;
  /** Applied to both th and td, e.g. { width: 120, textAlign: 'right' }. */
  style?: React.CSSProperties;
  /** Stops long values wrapping — useful for dates and amounts. */
  nowrap?: boolean;
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string | number;
  isLoading?: boolean;
  error?: Error | null;
  /** Shown when there are no rows and no error. */
  emptyMessage?: ReactNode;
  onRowClick?: (row: T) => void;
  /** Keeps the previous rows visible, dimmed, while a refetch is in flight. */
  isFetching?: boolean;
  testId?: string;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  isLoading = false,
  error = null,
  emptyMessage = 'No records found.',
  onRowClick,
  isFetching = false,
  testId,
}: DataTableProps<T>) {
  const colSpan = columns.length;

  return (
    <div className="table-wrap" data-testid={testId}>
      <table className="table" style={{ opacity: isFetching && !isLoading ? 0.55 : 1 }}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                style={{ ...(c.nowrap ? { whiteSpace: 'nowrap' } : null), ...c.style }}
              >
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {isLoading && (
            <tr>
              <td colSpan={colSpan} className="table-state muted">
                Loading…
              </td>
            </tr>
          )}

          {!isLoading && error && (
            <tr>
              <td colSpan={colSpan} className="table-state">
                <span className="error-text" role="alert">
                  {error.message}
                </span>
              </td>
            </tr>
          )}

          {!isLoading && !error && rows.length === 0 && (
            <tr>
              <td colSpan={colSpan} className="table-state muted">
                {emptyMessage}
              </td>
            </tr>
          )}

          {!isLoading &&
            !error &&
            rows.map((row, i) => (
              <tr
                key={rowKey(row, i)}
                onClick={onRowClick ? () => onRowClick(row) : undefined}
                className={onRowClick ? 'is-clickable' : undefined}
              >
                {columns.map((c) => (
                  <td
                    key={c.key}
                    style={{ ...(c.nowrap ? { whiteSpace: 'nowrap' } : null), ...c.style }}
                  >
                    {c.cell(row, i)}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

import { useCallback, useMemo, useState } from 'react';

export interface Pagination {
  page: number;
  pageSize: number;
  offset: number;
  /** Total row count from the server; drives lastPage. */
  setTotal: (total: number) => void;
  total: number;
  lastPage: number;
  canPrev: boolean;
  canNext: boolean;
  next: () => void;
  prev: () => void;
  goTo: (page: number) => void;
  /** Call whenever filters change — a stale offset shows an empty page. */
  reset: () => void;
  /** "1–50 of 812", or "0 entries". */
  label: string;
}

/**
 * Offset pagination, matching how every list endpoint in this API works
 * (`?limit=&offset=` returning `{ total, rows }`).
 */
export function usePagination(pageSize = 50): Pagination {
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);

  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
  const canPrev = page > 0;
  const canNext = page < lastPage;

  const next = useCallback(() => setPage((p) => p + 1), []);
  const prev = useCallback(() => setPage((p) => Math.max(0, p - 1)), []);
  const goTo = useCallback((p: number) => setPage(Math.max(0, p)), []);
  const reset = useCallback(() => setPage(0), []);

  const label = useMemo(() => {
    if (total === 0) return '0 entries';
    const from = page * pageSize + 1;
    const to = Math.min((page + 1) * pageSize, total);
    return `${from}–${to} of ${total}`;
  }, [page, pageSize, total]);

  return {
    page,
    pageSize,
    offset: page * pageSize,
    total,
    setTotal,
    lastPage,
    canPrev,
    canNext,
    next,
    prev,
    goTo,
    reset,
    label,
  };
}

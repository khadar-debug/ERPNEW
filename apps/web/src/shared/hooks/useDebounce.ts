import { useEffect, useState } from 'react';

/**
 * Debounced mirror of a value. Use for search boxes so typing doesn't fire a
 * request per keystroke — the legacy screens used explicit Search buttons, so
 * 300ms keeps the request volume in the same ballpark while feeling live.
 */
export function useDebounce<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);

  return debounced;
}

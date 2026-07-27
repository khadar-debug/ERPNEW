import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary, ToastProvider } from '@shared/ui';

/**
 * Query defaults chosen to match how the legacy app actually behaved:
 *
 * - staleTime 0 and refetchOnWindowFocus false: index.html refetched whenever
 *   you re-entered a screen, but never spontaneously while you sat on one.
 *   Background refetch on focus would be new behaviour, so it stays off.
 * - retry false: api() never retried. A failed call showed an error. Keeping
 *   retries off means error timing looks the same to the user.
 */
function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 0,
        gcTime: 5 * 60 * 1000,
        refetchOnWindowFocus: false,
        retry: false,
      },
      mutations: { retry: false },
    },
  });
}

export function AppProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(makeQueryClient);
  return (
    // Outermost boundary: catches crashes in the shell itself, not just the
    // routed page. Without it a bad render blanks the screen entirely.
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>{children}</ToastProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

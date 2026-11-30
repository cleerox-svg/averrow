// The app's single TanStack QueryClient, module-level so non-React code
// (tenant switching) can clear the cache: a switch must never show one
// tenant's cached rows under another.

import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      // Page-load perf: the default staleTime of 0 refetched every query on
      // every mount (route change, tab switch). 5 min matches Ops' intent;
      // hot reads (dashboard, alerts, threats) keep their own shorter
      // per-query staleTime, and every tenant mutation invalidates its keys.
      staleTime: 5 * 60_000,
      refetchOnWindowFocus: false,
    },
  },
});

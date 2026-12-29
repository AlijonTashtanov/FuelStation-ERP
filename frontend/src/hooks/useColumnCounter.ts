import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/client';

export interface ColumnCounter {
  columnId: string;
  columnNumber: number;
  /** Pult 902 (lifetime volume, L). Null while filling / disconnected. */
  lifetimeLiters: number | null;
  totalCount: number | null;
  skipped?: 'filling';
  error?: string;
}

/**
 * On-demand pult 902 (lifetime) for ONE column. Fetched exactly ONCE when the
 * column is at CLEAN IDLE (`enabled`), never on an interval: 902 only changes
 * after a fill, and the pump refuses a counter read unless idle. Callers pass
 * `enabled = clean-idle` and re-read after a fill by invalidating
 * `['columns', id, 'counter']` on that column's `completed` socket event.
 *
 * Shared by the dashboard card + the fill modal — same query key, so they dedupe
 * to a single hardware read and one cached value.
 */
export function useColumnCounter(columnId: string, enabled: boolean) {
  return useQuery<ColumnCounter>({
    queryKey: ['columns', columnId, 'counter'],
    queryFn: () => api.get(`/columns/${columnId}/counter`).then((r) => r.data),
    enabled,
    staleTime: Infinity,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    // Keep the last good value on screen while a fill runs (query disabled).
    gcTime: 30 * 60_000,
  });
}

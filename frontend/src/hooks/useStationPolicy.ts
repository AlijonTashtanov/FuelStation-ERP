import { useQuery } from '@tanstack/react-query';
import { api } from '@/api/client';

/** The owner's (CEO panel) rules for this station, as the backend resolved
 *  them. Defaults = today's behaviour (nothing hidden, no history limit). */
export interface StationPolicy {
  /** False until the first /settings/layout response has landed (or failed).
   *  Gates that must not flash the hidden thing wait for it. */
  ready: boolean;
  /** Hide the 902 (pump lifetime counter) column on the Sales page. */
  hide902: boolean;
  /** Hide the Statistics page: menu entry + route (the API refuses too). */
  hideStatistics: boolean;
  /** Earliest moment the history pages may show — canonical local
   *  "YYYY-MM-DD HH:mm:ss" (what DateRangePicker speaks) — or null. */
  historyFrom: string | null;
}

/**
 * Reads the station policy off the permission-free `/settings/layout` — the
 * same query key + cache the Dashboard uses for its layout knobs, so every role
 * gets it and no extra request is made when both are on screen. Until the
 * first response lands (or on any error) the defaults apply; the backend
 * enforces the same floor on its side, so a first unclamped request can never
 * leak past it — it just re-runs clamped once the policy is known.
 */
export function useStationPolicy(): StationPolicy {
  const { data, isPending } = useQuery<{
    hide902?: boolean;
    hideStatistics?: boolean;
    historyFrom?: string | null;
  }>({
    queryKey: ['settings', 'layout'],
    queryFn: () => api.get('/settings/layout').then((r) => r.data),
    staleTime: 60_000,
    // A rule the owner flips while the operator sits on a page still lands
    // within a minute (the pull brings it to the station in ~30 s).
    refetchInterval: 60_000,
  });
  return {
    ready: !isPending,
    hide902: data?.hide902 === true,
    hideStatistics: data?.hideStatistics === true,
    historyFrom: data?.historyFrom || null,
  };
}

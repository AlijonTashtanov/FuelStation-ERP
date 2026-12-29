import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export type UrlPatch = Record<string, string | number | undefined | null>;

export function useUrlState() {
  const [sp, setSp] = useSearchParams();

  const update = useCallback(
    (patch: UrlPatch) => {
      setSp((prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined || v === null || v === '') next.delete(k);
          else next.set(k, String(v));
        }
        return next;
      });
    },
    [setSp],
  );

  return { sp, update };
}

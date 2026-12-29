import { SyncConfig } from './sync.config';

/** Station auth + routing headers every edge→cloud call carries. Prefer the LIVE
 *  process.env token over the cfg captured at construction, so a first-boot token
 *  rotation (StationTokenRotateService updates process.env.STATION_TOKEN) is picked
 *  up immediately by every already-constructed sync client — no restart needed. */
function headers(cfg: SyncConfig): Record<string, string> {
  const token = String(process.env.STATION_TOKEN || cfg.stationToken);
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-tenant-code': cfg.tenantCode,
    'x-fillial-code': cfg.fillialCode,
  };
}

export class SyncHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** POST JSON to a cloud sync route. Throws SyncHttpError on non-2xx so callers
 *  can distinguish transport/5xx (retry) from a clean response. An optional
 *  `timeoutMs` aborts a hung request — the background push/pull/heartbeat loops
 *  omit it (they self-reschedule), but one-shot callers (e.g. log-upload) pass one
 *  so a stalled cloud can't wedge a caller-side in-flight flag indefinitely. */
export async function postJson<T>(
  cfg: SyncConfig,
  path: string,
  body: unknown,
  timeoutMs?: number,
): Promise<T> {
  const res = await fetch(`${cfg.cloudUrl}/api/sync/${path}`, {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify(body),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (!res.ok) throw new SyncHttpError(`POST ${path} → ${res.status}`, res.status);
  return (await res.json()) as T;
}

export async function getJson<T>(
  cfg: SyncConfig,
  path: string,
  query: Record<string, string | null | undefined>,
): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v != null) qs.set(k, v);
  const res = await fetch(`${cfg.cloudUrl}/api/sync/${path}?${qs.toString()}`, {
    method: 'GET',
    headers: headers(cfg),
  });
  if (!res.ok) throw new SyncHttpError(`GET ${path} → ${res.status}`, res.status);
  return (await res.json()) as T;
}

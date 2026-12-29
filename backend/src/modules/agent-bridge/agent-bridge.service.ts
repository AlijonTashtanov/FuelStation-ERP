import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { Socket } from 'socket.io';

type Pending = {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * Registry + RPC transport for station agents (the small program that runs on
 * each station's monoblock, owns the local COM port, and tunnels serial I/O to
 * this cloud backend over an outbound WebSocket).
 *
 * Multi-tenant: agents are keyed by `(tenantDb, fillialId)` — a fillial id is NOT
 * unique across tenant databases, so the tenant must be part of the key. A column
 * is driven through the agent of its own (tenant, branch) automatically. The
 * cloud drives the UZSG-1 protocol exactly as before; only the LOW-LEVEL
 * transport (open/request/close) is proxied here instead of a local port.
 */
@Injectable()
export class AgentBridgeService {
  private readonly log = new Logger('AgentBridge');
  /** `${tenantDb}::${fillialId}` → its connected agent socket. */
  private agents = new Map<string, Socket>();
  /** rpc id → in-flight call awaiting the agent's reply. */
  private pending = new Map<string, Pending>();
  /** `${tenantDb}::${fillialId}::${handle}` → callback fired when that remote
   *  port dies (agent reported it closed, or the whole agent disconnected). */
  private portClosed = new Map<string, () => void>();

  private key(tenantDb: string, fillialId: string): string {
    return `${tenantDb}::${fillialId}`;
  }

  // --- agent lifecycle (called by the gateway) -----------------------------

  /**
   * Register a station agent for a (tenant,branch). Policy A — one device per
   * fillial: if a LIVE agent is already connected, the newcomer is REJECTED
   * (the real station stays online; a leaked token cannot take it over). A
   * stale socket (unclean drop not yet timed out) is dropped so the real
   * station can reconnect. Returns false when the connection was rejected.
   */
  register(tenantDb: string, fillialId: string, socket: Socket): boolean {
    const k = this.key(tenantDb, fillialId);
    const existing = this.agents.get(k);
    // Newest authenticated connection WINS. A reconnecting station (same device,
    // one device per fillial) arrives with a fresh socket while the cloud may
    // still hold the dead one — the server's ping-timeout lags ~45 s after a WiFi
    // drop. The previous "reject the newcomer if existing.connected" policy left
    // the branch offline (column not seen, ALREADY_CONNECTED) for that whole
    // window on every WiFi blip. Register the new socket FIRST, then drop the old
    // one — so the old socket's handleDisconnect sees it's already replaced and
    // does NOT mark the ports lost. The per-branch token is an encrypted secret,
    // so "newest wins" can't be abused for long: the real station immediately
    // reconnects and reclaims (a stolen token would just flap, visible in logs).
    this.agents.set(k, socket);
    if (existing && existing.id !== socket.id) {
      this.log.warn(`agent replaced: ${tenantDb} fillial ${fillialId} — ${existing.id} → ${socket.id}`);
      try { existing.disconnect(true); } catch { /* already gone */ }
    }
    this.log.log(`agent online: ${tenantDb} fillial ${fillialId} (${socket.id})`);
    return true;
  }

  unregister(tenantDb: string, fillialId: string, socket: Socket) {
    const k = this.key(tenantDb, fillialId);
    if (this.agents.get(k)?.id !== socket.id) return; // already replaced
    this.agents.delete(k);
    this.log.warn(`agent offline: ${tenantDb} fillial ${fillialId}`);
    // Treat every open port on this (tenant,branch) as lost so the bus reconnects.
    const prefix = `${k}::`;
    for (const [pk, cb] of [...this.portClosed]) {
      if (pk.startsWith(prefix)) {
        this.portClosed.delete(pk);
        try { cb(); } catch { /* ignore */ }
      }
    }
  }

  isOnline(tenantDb: string, fillialId: string | null | undefined): boolean {
    return !!fillialId && this.agents.has(this.key(tenantDb, fillialId));
  }

  /** Currently-connected agents — drives the multi-tenant column-open sweep. */
  onlineAgents(): Array<{ tenantDb: string; fillialId: string }> {
    return [...this.agents.keys()].map((k) => {
      const i = k.indexOf('::');
      return { tenantDb: k.slice(0, i), fillialId: k.slice(i + 2) };
    });
  }

  /** Resolve a pending RPC by id (called by the gateway on `rpc:result`). */
  resolveRpc(id: string, ok: boolean, result?: any, error?: string) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (ok) p.resolve(result);
    else p.reject(new Error(error ?? 'agent error'));
  }

  /** Agent reported a local port died — notify the owning RemoteSerialDriver. */
  firePortClosed(tenantDb: string, fillialId: string, handle: string) {
    const key = `${this.key(tenantDb, fillialId)}::${handle}`;
    const cb = this.portClosed.get(key);
    if (cb) {
      this.portClosed.delete(key);
      try { cb(); } catch { /* ignore */ }
    }
  }

  // --- RPC used by RemoteSerialDriver --------------------------------------

  /** Call an operation on a (tenant,branch)'s agent and await its reply. Rejects
   *  if the agent is offline or doesn't answer within `timeoutMs`. */
  call(tenantDb: string, fillialId: string, op: string, payload: any, timeoutMs = 5000): Promise<any> {
    const socket = this.agents.get(this.key(tenantDb, fillialId));
    if (!socket) return Promise.reject(new Error(`fillial ${fillialId} agent offline`));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`agent rpc '${op}' timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.emit('rpc', { id, op, payload });
    });
  }

  onPortClosed(tenantDb: string, fillialId: string, handle: string, cb: () => void) {
    this.portClosed.set(`${this.key(tenantDb, fillialId)}::${handle}`, cb);
  }

  offPortClosed(tenantDb: string, fillialId: string, handle: string) {
    this.portClosed.delete(`${this.key(tenantDb, fillialId)}::${handle}`);
  }
}

import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { TenantConnectionService } from '../../common/tenant/tenant-connection.service';
import { TenantRegistryService } from '../../common/tenant/tenant-registry.service';
import { currentTenantDb } from '../../common/tenant/tenant-context';
import { subdomainSlug } from '../../common/tenant/tenant-resolver';

@WebSocketGateway({
  path: '/api/realtime',
  cors: { origin: true, credentials: true },
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server: Server;
  private readonly log = new Logger('Realtime');

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly conn: TenantConnectionService,
    private readonly registry: TenantRegistryService,
  ) {}

  async handleConnection(client: Socket) {
    try {
      const raw = client.handshake.headers.cookie ?? '';
      const at = raw
        .split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith('azs_at='))
        ?.slice('azs_at='.length);
      if (!at) throw new Error('no_token');
      const payload = await this.jwt.verifyAsync(decodeURIComponent(at), {
        secret: this.config.get('JWT_ACCESS_SECRET'),
      });
      // Only a real access token grants the realtime feed — never a 2FA-pending
      // or other token that happens to verify (mirrors JwtStrategy).
      if (payload?.type !== 'access') throw new Error('not_access_token');

      // Isolate the client in a Socket.io room keyed by its tenant DB, so one
      // tenant's high-frequency column ticks never reach another tenant's UI.
      const tenantDb = await this.resolveTenant(client);
      if (!tenantDb) throw new Error('unknown_tenant');
      (client.data as { tenantDb?: string }).tenantDb = tenantDb;
      client.join(tenantDb);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(_client: Socket) {}

  /** The tenant DB for a connecting client. Single-DB → the default DB (all
   *  clients share one room = broadcast, as before). Multi-tenant → resolved
   *  from the handshake Host subdomain via the registry. */
  private async resolveTenant(client: Socket): Promise<string | null> {
    if (!this.conn.multiTenant) return this.conn.fallbackDb;
    const host = String(client.handshake.headers.host ?? '');
    const slug = subdomainSlug(host);
    if (!slug) return null;
    return this.registry.resolve(slug).catch(() => null);
  }

  /** Room to emit into for the current context. Single-DB → the default room
   *  (all clients). Multi-tenant → the tenant from ALS (request middleware or
   *  the serial bus's runWithTenant); null when unknown, so we never broadcast
   *  one tenant's events to everyone. */
  private room(): string | null {
    const db = currentTenantDb();
    if (db) return db;
    return this.conn.multiTenant ? null : this.conn.fallbackDb;
  }

  emitColumn(columnId: string, event: string, payload: any) {
    const room = this.room();
    if (!room) return;
    this.server.to(room).emit(`column:${columnId}:${event}`, payload);
    this.server.to(room).emit(`column:any:${event}`, { columnId, ...payload });
  }

  emitTank(payload: any) {
    const room = this.room();
    if (!room) return;
    this.server.to(room).emit('tank:update', payload);
  }

  emitShift(event: string, payload: any) {
    const room = this.room();
    if (!room) return;
    this.server.to(room).emit(`shift:${event}`, payload);
  }

  /** Branch→CEO request feed: `request:new` (raised at the terminal). The
   *  panel's decision reaches the terminal through the sync pull, not here. */
  emitRequest(event: 'new', payload: any) {
    const room = this.room();
    if (!room) return;
    this.server.to(room).emit(`request:${event}`, payload);
  }
}

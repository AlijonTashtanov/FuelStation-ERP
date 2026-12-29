import {
  WebSocketGateway,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { Socket } from 'socket.io';
import { AgentBridgeService } from './agent-bridge.service';
import { decryptAgentSecret } from './agent-secret.crypto';
import { Fillial } from '../fillials/fillial.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { TenantRegistryService } from '../../common/tenant/tenant-registry.service';
import { runWithTenant } from '../../common/tenant/tenant-context';

interface AgentData {
  tenantDb?: string;
  fillialId?: string;
}

/** Constant-time secret comparison. Both sides are hashed to a fixed 32 bytes
 *  first, so the compare never leaks length and timingSafeEqual always gets
 *  equal-length buffers. Empty/missing tokens never match a real secret. */
function secretsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * WebSocket endpoint that station agents connect to (outbound from each
 * monoblock — no inbound port/forwarding needed). Auth (multi-tenant): the agent
 * sends `{ tenantCode, fillialCode, token }`; the token is checked (constant
 * time) against that BRANCH'S OWN secret — stored encrypted per-fillial in the
 * central `agent_credentials` table and decrypted here. The branch code is then
 * resolved to its `fillialId` WITHIN the agent's tenant DB, and the socket
 * registered under `(tenantDb, fillialId)` so the cloud routes that branch's I/O.
 */
@WebSocketGateway({ path: '/api/agent', cors: { origin: true } })
export class AgentGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger('AgentGateway');

  constructor(
    private readonly bridge: AgentBridgeService,
    private readonly tdb: TenantDb,
    private readonly registry: TenantRegistryService,
  ) {}

  async handleConnection(client: Socket) {
    const fillialCode = String(client.handshake.auth?.fillialCode ?? '').trim();
    const token = String(client.handshake.auth?.token ?? '');

    // Station agents authenticate per-FILLIAL (multi-tenant only): the agent sends
    // { tenantCode, fillialCode, token } and the token is checked (constant time)
    // against that BRANCH's own secret — stored ENCRYPTED in the central
    // `agent_credentials` table (managed via the admin panel, which also hands out
    // the configured agent bundle) and decrypted here. There is no shared secret.
    if (!this.tdb.multiTenant) {
      this.log.warn('agent rejected — station agents require multi-tenant mode');
      return client.disconnect(true);
    }
    const tenantCode = String(client.handshake.auth?.tenantCode ?? '').trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(tenantCode)) {
      this.log.warn(`agent rejected — bad tenantCode '${tenantCode}'`);
      return client.disconnect(true);
    }
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(fillialCode)) {
      this.log.warn(`agent rejected — bad fillialCode '${fillialCode}'`);
      return client.disconnect(true);
    }
    const tenantDb = await this.registry.resolve(tenantCode).catch(() => null);
    if (!tenantDb) {
      this.log.warn(`agent rejected — unknown tenant '${tenantCode}'`);
      return client.disconnect(true);
    }
    // Per-fillial encrypted secret from the central agent_credentials table.
    const blob = await this.registry.agentCredentialFor(tenantCode, fillialCode).catch(() => null);
    if (!blob) {
      this.log.warn(`agent rejected — no credential for ${tenantCode}/${fillialCode}`);
      return client.disconnect(true);
    }
    const expectedSecret = decryptAgentSecret(blob); // null on missing/wrong CONFIG_ENC_KEY or corrupt blob
    if (!expectedSecret) {
      this.log.error(`agent secret decrypt failed for ${tenantCode}/${fillialCode} (check CONFIG_ENC_KEY)`);
      return client.disconnect(true);
    }
    if (!secretsMatch(token, expectedSecret)) {
      this.log.warn(`agent auth failed (fillial '${fillialCode}')`);
      return client.disconnect(true);
    }

    const fillial = await runWithTenant(tenantDb, async () => {
      const repo = await this.tdb.repo(Fillial);
      return repo.findOne({ where: { code: fillialCode } });
    }).catch(() => null);
    if (!fillial) {
      this.log.warn(`agent rejected — no fillial '${fillialCode}' in ${tenantDb}`);
      return client.disconnect(true);
    }

    // Policy A: one device per fillial. If a live agent is already connected
    // for this branch, reject this (duplicate) connection and keep the first.
    // client.data stays unset on rejection, so handleDisconnect won't touch the
    // registered agent.
    const accepted = this.bridge.register(tenantDb, fillial.id, client);
    if (!accepted) {
      client.emit('error', { code: 'ALREADY_CONNECTED', message: 'another agent is already connected for this fillial' });
      return client.disconnect(true);
    }
    (client.data as AgentData).tenantDb = tenantDb;
    (client.data as AgentData).fillialId = fillial.id;
  }

  handleDisconnect(client: Socket) {
    const { tenantDb, fillialId } = (client.data as AgentData) ?? {};
    if (tenantDb && fillialId) this.bridge.unregister(tenantDb, fillialId, client);
  }

  @SubscribeMessage('rpc:result')
  onRpcResult(@MessageBody() msg: { id: string; ok: boolean; result?: any; error?: string }) {
    if (msg?.id) this.bridge.resolveRpc(msg.id, !!msg.ok, msg.result, msg.error);
  }

  @SubscribeMessage('port-closed')
  onPortClosed(@ConnectedSocket() client: Socket, @MessageBody() msg: { handle: string }) {
    const { tenantDb, fillialId } = (client.data as AgentData) ?? {};
    if (tenantDb && fillialId && msg?.handle) this.bridge.firePortClosed(tenantDb, fillialId, msg.handle);
  }
}

import { Logger } from '@nestjs/common';
import { TrkDriver } from './driver.interface';
import { AgentBridgeService } from '../../agent-bridge/agent-bridge.service';

export interface RemoteSerialOptions {
  tenantDb: string;
  fillialId: string;
  path: string;
  baudRate?: number;
  bridge: AgentBridgeService;
  /** Fired when the remote port dies (agent reported it, or the agent went
   *  offline) — same contract as the former local COM transport, so the protocol layer
   *  reconnect path is identical for local and remote columns. */
  onClose?: (err?: Error) => void;
}

/**
 * A {@link TrkDriver} whose serial I/O happens on a remote station agent
 * instead of a local port. `request()` ships the frame to the agent over the
 * bridge and resolves with the reply — the UZSG-1 protocol layer above is
 * unchanged and can't tell local from remote.
 */
export class RemoteSerialDriver implements TrkDriver {
  private readonly log = new Logger('RemoteSerialDriver');
  private handle: string | null = null;

  constructor(private readonly opts: RemoteSerialOptions) {}

  async open(): Promise<void> {
    const { handle } = await this.opts.bridge.call(this.opts.tenantDb, this.opts.fillialId, 'open', {
      path: this.opts.path,
      baudRate: this.opts.baudRate ?? 9600,
    });
    if (!handle) throw new Error('agent did not return a port handle');
    this.handle = handle;
    // Subscribe to remote port death → propagate as our onClose.
    this.opts.bridge.onPortClosed(this.opts.tenantDb, this.opts.fillialId, handle, () => {
      this.handle = null;
      this.opts.onClose?.(new Error('remote port closed'));
    });
    this.log.log(`opened remote ${this.opts.path} on ${this.opts.tenantDb} fillial ${this.opts.fillialId}`);
  }

  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    if (!handle) return;
    this.opts.bridge.offPortClosed(this.opts.tenantDb, this.opts.fillialId, handle);
    await this.opts.bridge
      .call(this.opts.tenantDb, this.opts.fillialId, 'close', { handle })
      .catch(() => undefined);
  }

  async request(frame: Buffer, timeoutMs = 2000): Promise<Buffer> {
    if (!this.handle) throw new Error('remote serial port not open');
    // Allow the agent's own serial timeout to elapse before the RPC times out.
    const res = await this.opts.bridge.call(
      this.opts.tenantDb,
      this.opts.fillialId,
      'request',
      { handle: this.handle, frameHex: frame.toString('hex'), timeoutMs },
      timeoutMs + 2000,
    );
    if (!res?.replyHex) throw new Error('agent returned no reply');
    return Buffer.from(res.replyHex, 'hex');
  }
}

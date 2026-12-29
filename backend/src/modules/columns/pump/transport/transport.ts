/**
 * The wire/transport contract — the seam between "bytes on a serial link" and
 * a protocol layer above it. Knows NOTHING about any command set: it opens a
 * link, ships a request frame, resolves the reply (or reports silence), and
 * signals an unexpected death exactly once.
 *
 * Implemented in `../../serial/` by `SerialDriver` (a local COM port — the
 * in-process UZSG-1 driver opens it for a plain serial adapter) and by
 * `RemoteSerialDriver` (tunnels I/O to a station agent; the retired agent path).
 */
export interface ITransport {
  /** Open the underlying link. Rejects if it cannot be opened. */
  open(): Promise<void>;

  /** Close the link. Safe to call when already closed; the resulting close is
   *  DELIBERATE and must NOT fire `onClose`. */
  close(): Promise<void>;

  /**
   * Write a request frame and resolve with the reply.
   *
   * Master-slave bus: every command yields exactly one reply frame. Resolves
   * with a full de-framed frame, or REJECTS when the reply times out / arrives
   * partial (a misframed reply must never masquerade as a status — invariant
   * I2). One request in flight at a time; the caller (the pump actor's mailbox)
   * guarantees that, so a second overlapping request is a programming error.
   */
  request(frame: Buffer, timeoutMs?: number): Promise<Buffer>;

  /** Send a line BREAK (some firmware uses it to enter service mode). Optional —
   *  not every transport supports it. */
  sendBreak?(durationMs?: number): Promise<void>;
}

/** Fired ONCE when a link dies unexpectedly (USB unplug, adapter reset, agent
 *  offline) — never on a deliberate close(). Lets the owner tear down and
 *  reconnect instead of polling a dead handle forever (invariant I3). */
export type TransportOnClose = (err?: Error) => void;

/** Everything a transport needs to be constructed. The pump actor passes this to
 *  a {@link TransportFactory}; the factory picks the concrete class. */
export interface TransportOptions {
  /** Device node: 'COM3', 'SIM1', '/dev/ttyUSB0', … */
  path: string;
  baudRate: number;
  onClose: TransportOnClose;
}

/** Builds the transport for a pump session. Injected so the runtime can choose
 *  local / remote / simulator without the protocol layer knowing which. */
export type TransportFactory = (opts: TransportOptions) => ITransport;

/**
 * Low-level serial transport for a fuel-dispenser (TRK) bus.
 *
 * This is the wire/transport contract only — it knows nothing about the АСКА-01
 * command set. Higher layers (`AskaDriver`) build/parse frames and drive the
 * protocol state machine on top of `request()`.
 */
export interface TrkDriver {
  /** Open the underlying port. Rejects if it cannot be opened. */
  open(): Promise<void>;

  /** Close the port. Safe to call when already closed. */
  close(): Promise<void>;

  /**
   * Write a request frame and resolve with the reply.
   *
   * Master-slave bus: every command yields one reply frame. Resolves with a
   * full frame as soon as one is de-framed, or with whatever partial bytes
   * arrived when `timeoutMs` elapses; rejects only when nothing came back.
   */
  request(frame: Buffer, timeoutMs?: number): Promise<Buffer>;

  /** Send a line BREAK (some firmware uses it to enter service mode). */
  sendBreak?(durationMs?: number): Promise<void>;
}

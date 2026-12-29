import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Terminal-global state (singleton, id = 1). Holds values that belong to the
 * physical terminal rather than to any one branch. Currently just the active
 * branch this terminal writes by default for inserts made OUTSIDE an HTTP
 * request (serial/pult fills, cron, bootstrap) — see FillialSubscriber /
 * FillialContext. Per-branch config (tank, price, …) lives in `settings`.
 */
@Entity('terminal_state')
export class TerminalState {
  @PrimaryColumn({ type: 'tinyint', default: 1 })
  id: number;

  @Column({ type: 'bigint', unsigned: true, nullable: true })
  currentFillialId: string | null;

  // ─── Faza C: DRM-lease (license enforcement) ───
  /** The cloud-signed lease JWT currently held by this edge. */
  @Column({ type: 'text', nullable: true })
  leaseJwt: string | null;

  /** Cached min(paidUntil, recheckBy) — when the lease stops being usable. */
  @Column({ type: 'datetime', nullable: true })
  leaseExpiresAt: Date | null;

  /** This machine's hardware fingerprint, captured on first run; the lease must
   *  match it. */
  @Column({ type: 'varchar', length: 128, nullable: true })
  hardwareFingerprint: string | null;

  /** Random per-install secret (hex), generated once and folded into the hardware
   *  fingerprint so a clone can't reproduce it by spoofing public MAC/UUID. Lives
   *  ONLY in this encrypted edge DB; losing the DB means an admin re-bind. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  bindSecret: string | null;

  /** Monotonic high-water clock for anti-rollback: the latest wall-clock time
   *  the edge has ever observed. A boot that sees `now < lastSeenAt - skew`
   *  means the clock was wound back (offline expiry-extension attack) → reject. */
  @Column({ type: 'datetime', nullable: true })
  lastSeenAt: Date | null;

  /** When the lease was last successfully refreshed from the cloud. */
  @Column({ type: 'datetime', nullable: true })
  leaseRefreshedAt: Date | null;
}

/**
 * The lease is an EdDSA-signed JWT issued by azs-erp-admin (the billing
 * authority). Its claims are READABLE (not secret) but TAMPER-PROOF — protection
 * comes from the enforcement gate + hardware bind, not from secrecy (the honest
 * "Netflix-level" model). The edge verifies the signature with admin's bundled
 * ed25519 PUBLIC key.
 */
export interface LeaseClaims {
  /** Tenant slug + branch this lease authorizes. */
  tenantSlug: string;
  fillialCode: string;
  /** Machine this lease is bound to — must equal the edge's local fingerprint. */
  hwFingerprint: string;
  /** Subscription end (ISO). The station may run until this. */
  paidUntil: string;
  /** Forced re-check deadline (ISO) = issuedAt + offline-grace (7d). After this
   *  the edge MUST reconfirm with the cloud or stop. */
  recheckBy: string;
  /** When the lease was signed (ISO). */
  issuedAt: string;
  /** AES key (base64) that decrypts the protocol module.enc (Faza C-4). */
  contentKey?: string;
  /** Lease schema version. */
  leaseVersion: number;
}

export type LicenseStatusCode = 'valid' | 'expired' | 'hw_mismatch' | 'rollback' | 'none' | 'bad_sig';

export interface LicenseStatus {
  code: LicenseStatusCode;
  /** True only when code === 'valid' — the gate's single source of truth. */
  ok: boolean;
  /** min(paidUntil, recheckBy) — when the current lease stops being usable. */
  effectiveExpiry: Date | null;
  claims: LeaseClaims | null;
  detail?: string;
}

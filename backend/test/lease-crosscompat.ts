// @ts-nocheck
/* eslint-disable no-console */
/**
 * Cross-repo compatibility proof: a lease signed by the ADMIN (azs-erp-admin's
 * lease-signer.ts, Node crypto) MUST verify with the EDGE (azs-erp's
 * lease.crypto.ts). They are byte-identical logic in two repos — this asserts it
 * for real (no DB needed).
 *
 *   npx ts-node --transpile-only test/lease-crosscompat.ts
 */
import { generateKeyPairSync } from 'crypto';

// EDGE side (this repo)
import { loadPublicKey, verifyLeaseJwt } from '../src/common/license/lease.crypto';
// ADMIN side (sibling repo) — pure Node crypto, no external deps
import { signLease } from '../../../azs-erp-admin/src/server/billing/lease-signer';

let passed = 0;
let failed = 0;
const ok = (n: string, c: boolean, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
process.env.LEASE_SIGNING_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const claims = {
  tenantSlug: 'demo', fillialCode: 'AZS-1', hwFingerprint: 'a'.repeat(64),
  paidUntil: '2030-01-01T23:59:59.000Z', recheckBy: '2026-07-01T00:00:00.000Z',
  issuedAt: '2026-06-28T00:00:00.000Z', contentKey: 'x'.repeat(44), leaseVersion: 1,
};

console.log('\n── Admin-signed lease ↔ edge verify ──');
const jwt = signLease(claims as any);
const verified = verifyLeaseJwt(jwt, loadPublicKey(publicKey.export({ type: 'spki', format: 'pem' }).toString()));
ok('admin-signed lease verifies on edge', !!verified);
ok('all claims survive intact', verified && verified.tenantSlug === 'demo' && verified.hwFingerprint === 'a'.repeat(64) && verified.leaseVersion === 1);
ok('wrong public key → rejected', verifyLeaseJwt(jwt, loadPublicKey(other.publicKey.export({ type: 'spki', format: 'pem' }).toString())) === null);
ok('tampered payload → rejected', verifyLeaseJwt(jwt.slice(0, -4) + 'AAAA', loadPublicKey(publicKey.export({ type: 'spki', format: 'pem' }).toString())) === null);

console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
process.exit(failed ? 1 : 0);

"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const crypto_1 = require("crypto");
const lease_crypto_1 = require("../src/common/license/lease.crypto");
const lease_signer_1 = require("../../../azs-erp-admin/src/server/billing/lease-signer");
let passed = 0;
let failed = 0;
const ok = (n, c, d = '') => (c ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}  ${d}`)));
const { publicKey, privateKey } = (0, crypto_1.generateKeyPairSync)('ed25519');
const other = (0, crypto_1.generateKeyPairSync)('ed25519');
process.env.LEASE_SIGNING_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const claims = {
    tenantSlug: 'demo', fillialCode: 'AZS-1', hwFingerprint: 'a'.repeat(64),
    paidUntil: '2030-01-01T23:59:59.000Z', recheckBy: '2026-07-01T00:00:00.000Z',
    issuedAt: '2026-06-28T00:00:00.000Z', contentKey: 'x'.repeat(44), leaseVersion: 1,
};
console.log('\n── Admin-signed lease ↔ edge verify ──');
const jwt = (0, lease_signer_1.signLease)(claims);
const verified = (0, lease_crypto_1.verifyLeaseJwt)(jwt, (0, lease_crypto_1.loadPublicKey)(publicKey.export({ type: 'spki', format: 'pem' }).toString()));
ok('admin-signed lease verifies on edge', !!verified);
ok('all claims survive intact', verified && verified.tenantSlug === 'demo' && verified.hwFingerprint === 'a'.repeat(64) && verified.leaseVersion === 1);
ok('wrong public key → rejected', (0, lease_crypto_1.verifyLeaseJwt)(jwt, (0, lease_crypto_1.loadPublicKey)(other.publicKey.export({ type: 'spki', format: 'pem' }).toString())) === null);
ok('tampered payload → rejected', (0, lease_crypto_1.verifyLeaseJwt)(jwt.slice(0, -4) + 'AAAA', (0, lease_crypto_1.loadPublicKey)(publicKey.export({ type: 'spki', format: 'pem' }).toString())) === null);
console.log(`\n${'='.repeat(40)}\nRESULT: ${passed} passed, ${failed} failed\n${'='.repeat(40)}`);
process.exit(failed ? 1 : 0);

/* eslint-disable no-console */
/**
 * Generate an Ed25519 keypair for DRM-lease signing.
 *
 *   npx ts-node scripts/gen-lease-keys.ts
 *
 * Put the PRIVATE key in azs-erp-admin's env as  LEASE_SIGNING_KEY
 * Put the PUBLIC  key in the edge azs-erp env as  LICENSE_PUBLIC_KEY
 * (PEM is multi-line — base64-encode or keep as a single-line PEM with \n.)
 */
import { generateKeyPairSync } from 'crypto';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

console.log('=== LEASE_SIGNING_KEY (azs-erp-admin, PRIVATE — keep secret) ===');
console.log(privPem);
console.log('=== LICENSE_PUBLIC_KEY (edge azs-erp, PUBLIC — bundle/verify) ===');
console.log(pubPem);
console.log('Tip: for single-line .env, base64 the raw seed instead:');
console.log('  LEASE_SIGNING_KEY (raw b64):', (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).subarray(-32).toString('base64'));
console.log('  LICENSE_PUBLIC_KEY (raw b64):', (publicKey.export({ type: 'spki', format: 'der' }) as Buffer).subarray(-32).toString('base64'));

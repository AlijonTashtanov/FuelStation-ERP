import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, KeyObject } from 'crypto';
import { LeaseClaims } from './lease.types';

/**
 * EdDSA (Ed25519) JWT sign/verify, byte-compatible with what `jose` produces on
 * the azs-erp-admin side (`SignJWT().setProtectedHeader({alg:'EdDSA'})`). A JWT
 * is `b64url(header).b64url(payload).b64url(sig)`; the signature covers the ASCII
 * `header.payload`. Node's native Ed25519 needs no dependency.
 */
const HEADER = { alg: 'EdDSA', typ: 'JWT' };

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlJson(obj: unknown): string {
  return b64url(Buffer.from(JSON.stringify(obj), 'utf8'));
}
function fromB64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Load an Ed25519 public key from a PEM (SPKI) or raw base64 string. */
export function loadPublicKey(pemOrB64: string): KeyObject {
  const s = pemOrB64.trim();
  if (s.includes('BEGIN')) return createPublicKey({ key: s, format: 'pem' });
  // Raw 32-byte base64 → wrap in DER SPKI prefix for Ed25519.
  const raw = Buffer.from(s, 'base64');
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

/** Load an Ed25519 private key from a PEM (PKCS8) or raw base64 string. */
export function loadPrivateKey(pemOrB64: string): KeyObject {
  const s = pemOrB64.trim();
  if (s.includes('BEGIN')) return createPrivateKey({ key: s, format: 'pem' });
  const raw = Buffer.from(s, 'base64');
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw]);
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

/** Sign a lease → compact JWT. Used by azs-erp-admin (and the local tests). */
export function signLeaseJwt(claims: LeaseClaims, privateKey: KeyObject): string {
  const signingInput = `${b64urlJson(HEADER)}.${b64urlJson(claims)}`;
  const sig = edSign(null, Buffer.from(signingInput, 'ascii'), privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

/** Verify a lease JWT's signature and return its claims, or null if the
 *  signature/format is invalid. Does NOT check expiry/hw — that is the
 *  LicenseService's job (it needs the claims regardless). */
export function verifyLeaseJwt(jwt: string, publicKey: KeyObject): LeaseClaims | null {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const signingInput = Buffer.from(`${h}.${p}`, 'ascii');
    const okSig = edVerify(null, signingInput, publicKey, fromB64url(s!));
    if (!okSig) return null;
    const header = JSON.parse(fromB64url(h!).toString('utf8'));
    if (header.alg !== 'EdDSA') return null;
    return JSON.parse(fromB64url(p!).toString('utf8')) as LeaseClaims;
  } catch {
    return null;
  }
}

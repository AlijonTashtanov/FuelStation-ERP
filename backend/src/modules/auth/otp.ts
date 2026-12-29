import { createHmac, randomInt, timingSafeEqual } from 'crypto';

/**
 * Stateless Telegram-OTP helpers for the login second factor. After the password
 * check, AuthService does NOT issue a session — it signs a short-lived "otp"
 * JWT (in the `azs_otp` cookie) carrying a KEYED HMAC of the 6-digit code, and
 * DMs the code to the user's linked chat. `/auth/verify-otp` re-derives the HMAC
 * from the submitted code and compares in constant time. The HMAC is keyed with
 * the server secret, so even if the signed cookie is decoded the code can't be
 * brute-forced offline. (JWT sign/verify lives in AuthService via JwtService.)
 */

/** Fallback code lifetime when the admin config can't be read. The real TTL comes
 *  from azs_erp_admin `telegram_messaging.otp.ttlSeconds` (see TelegramService). */
export const DEFAULT_OTP_TTL_SEC = 300;
/** Upper bound for the `azs_otp` cookie maxAge (≥ any admin-configured TTL, 60–3600).
 *  The JWT `exp` is the real expiry gate, so an over-long cookie is harmless. */
export const OTP_COOKIE_MAX_SEC = 3600;
/** Max wrong guesses for a single code before it's burned (re-login required). */
export const MAX_OTP_ATTEMPTS = 5;

/** Cryptographically-random 6-digit code (000000–999999). */
export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** Keyed HMAC of the code, bound to the user id so a code is account-specific. */
export function otpHash(secret: string, sub: string, code: string): string {
  return createHmac('sha256', secret).update(`${sub}:${code}`).digest('base64url');
}

/** Constant-time check of a submitted code against the stored hash. */
export function checkOtpCode(secret: string, sub: string, code: string, oth: string): boolean {
  const expected = Buffer.from(otpHash(secret, sub, code));
  const actual = Buffer.from(oth);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

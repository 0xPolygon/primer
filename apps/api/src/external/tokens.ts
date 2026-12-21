import { randomBytes, randomInt, createHash } from 'node:crypto';

/** 256-bit URL token for /share/:shareToken. Not the doc UUID by design. */
export function generateShareToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * 6-digit OTP. `crypto.randomInt` is cryptographically secure and unbiased
 * (rejection sampling internally), so no manual modulo handling is needed.
 */
export function generateOtpCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function hashOtpCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

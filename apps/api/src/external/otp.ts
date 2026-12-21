import type { Database } from '@primer/db';

import { v7 as uuidv7 } from 'uuid';

import { generateOtpCode, hashOtpCode } from './tokens.ts';

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;

/** One live code per recipient: issuing consumes any outstanding code. */
export async function issueOtp(
  externalShares: Database['externalShares'],
  recipientId: string,
): Promise<{ code: string }> {
  const code = generateOtpCode();
  await externalShares.issueOtp({
    id: uuidv7(),
    recipientId,
    codeHash: hashOtpCode(code),
    consumedAt: new Date(),
    expiresAt: new Date(Date.now() + OTP_TTL_MS),
  });
  return { code };
}

/**
 * Charge an attempt atomically BEFORE comparing, so concurrent guesses can
 * never exceed OTP_MAX_ATTEMPTS — the UPDATE's attempt_count guard is the
 * source of truth, not application logic. A successful verification also
 * consumes one attempt slot; the correct guess itself counts toward the
 * attempt limit, preserving the "at most 5 guesses total per code" guarantee.
 */
export async function verifyOtp(
  externalShares: Database['externalShares'],
  recipientId: string,
  code: string,
): Promise<boolean> {
  return externalShares.verifyOtp({
    recipientId,
    codeHash: hashOtpCode(code),
    maxAttempts: OTP_MAX_ATTEMPTS,
    consumedAt: new Date(),
  });
}

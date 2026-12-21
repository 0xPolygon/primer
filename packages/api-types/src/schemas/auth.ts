import { z } from 'zod';

import { ReturnTo } from './reads.js';

/**
 * The sign-in state the server keeps in a short-lived cookie between
 * `/auth/login` and `/auth/callback`. The server writes it and reads it back,
 * but the cookie travels through the browser, so the callback parses it
 * rather than trusting it; a cookie that does not parse is treated as absent.
 * Unknown keys are stripped.
 */
export const AuthStateCookie = z.object({
  state: z.string(),
  nonce: z.string(),
  codeVerifier: z.string(),
  returnTo: z.string().pipe(ReturnTo)
});

export type AuthStateCookie = z.infer<typeof AuthStateCookie>;

// A claim is read as text the way sign-in always has: any value is converted
// with String(), so an identity provider that sends a number still signs in,
// and a missing, null or empty claim is refused.
const ClaimText = z
  .unknown()
  .transform((value) => String(value ?? ''))
  .pipe(z.string().min(1));

/**
 * The identity claims sign-in needs from a verified ID token: subject, email
 * and display name, each as non-empty text. Other claims are stripped here;
 * the configured service-account claim is read separately, raw.
 */
export const OidcIdentityClaims = z.object({
  sub: ClaimText,
  email: ClaimText,
  name: ClaimText
});

export type OidcIdentityClaims = z.infer<typeof OidcIdentityClaims>;

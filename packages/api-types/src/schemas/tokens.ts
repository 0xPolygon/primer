import { z } from 'zod';

import { API_TOKEN_SCOPES, CONSENT_SCOPES } from '../scopes.js';

/** A scope as a request may name it: a consent bundle or a fine scope. */
const ScopeName = z.enum([...API_TOKEN_SCOPES, ...CONSENT_SCOPES]);

/** A non-empty list of scope names. */
const ScopeNames = z.array(ScopeName).min(1);

/**
 * The body of `POST /api/tokens` and of
 * `POST /api/service-accounts/:accountId/tokens`.
 *
 * - `name` is trimmed and must then be 1 to 100 characters.
 * - `scopes` is required: consent bundles or fine scopes, or `'full'` for
 *   every scope. A missing key is a refusal of its own, distinct from a value
 *   of the wrong shape, so the key is checked for presence before its value is
 *   parsed. Whether the principal may hold the scopes is the server's rule.
 * - `expiresAt` absent is the server's default (90 days for a person, no
 *   expiry for a service account); `null` is never; a string must be a time
 *   `Date.parse` reads, in the future when the request is parsed.
 *
 * Unknown keys are ignored.
 */
export const CreateTokenRequest = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .unknown()
    .refine((scopes) => scopes !== undefined)
    .pipe(z.union([z.literal('full'), ScopeNames])),
  expiresAt: z
    .union([
      z.null(),
      z.string().refine((time) => {
        const at = Date.parse(time);
        return !Number.isNaN(at) && at > Date.now();
      })
    ])
    .optional()
});

export type CreateTokenRequest = z.infer<typeof CreateTokenRequest>;

/**
 * The body of `PATCH /api/authorizations/:kind/:id`. At least one of `label`
 * and `scopes` must be present. `scopes` narrows an OAuth grant: bundles or
 * fine scopes, a non-empty subset of what it holds; widening goes through
 * consent again. The server cleans `label` and refuses one that is empty once
 * cleaned. Unknown keys are ignored.
 */
export const UpdateAuthorizationRequest = z
  .object({
    label: z.string().optional(),
    scopes: ScopeNames.optional()
  })
  .refine((update) => update.label !== undefined || update.scopes !== undefined);

export type UpdateAuthorizationRequest = z.infer<typeof UpdateAuthorizationRequest>;

/** The `:kind` of `/api/authorizations/:kind/:id`: what the credential is. */
export const AuthorizationKind = z.enum(['api_key', 'oauth_grant']);

export type AuthorizationKind = z.infer<typeof AuthorizationKind>;

/**
 * The body of `POST /api/service-accounts`. The name is trimmed and must then
 * be 1 to 64 characters. The server also refuses a name with no ASCII letter
 * or digit, from which it could not build the account's id. Unknown keys are
 * ignored.
 */
export const CreateServiceAccountRequest = z.object({
  name: z.string().trim().min(1).max(64)
});

export type CreateServiceAccountRequest = z.infer<typeof CreateServiceAccountRequest>;

import { z } from 'zod';

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/**
 * The body of `POST /oauth/register` (RFC 7591), as the server reads it before
 * its own checks. Registration is lenient by design, so a client sending
 * extra or oddly typed metadata still registers: a `client_name` that is not
 * a string reads as empty, entries of `redirect_uris` or `grant_types` that
 * are not strings are dropped, and a `grant_types` that is not an array means
 * the default pair. Each field is optional, so a missing one reads the same
 * way. Only a body that is not a JSON object is refused here.
 * The name's sanitising, the redirect-URI count and allow-list and the
 * supported grant types are checked by the server afterwards, in that order.
 */
export const OAuthClientRegistrationRequest = z.object({
  client_name: z.unknown().optional().transform((name) => (typeof name === 'string' ? name : '')),
  redirect_uris: z.unknown().optional().transform(strings),
  grant_types: z
    .unknown()
    .optional()
    .transform((grantTypes) => (Array.isArray(grantTypes) ? strings(grantTypes) : ['authorization_code', 'refresh_token']))
});

export type OAuthClientRegistrationRequest = z.infer<typeof OAuthClientRegistrationRequest>;

/**
 * The `grant_type` of a form-encoded `POST /oauth/token` (RFC 6749), which
 * selects the request schema that applies.
 */
export const OAuthTokenGrantType = z.object({
  grant_type: z.enum(['authorization_code', 'refresh_token'])
});

export type OAuthTokenGrantType = z.infer<typeof OAuthTokenGrantType>;

/**
 * A token request with `grant_type=authorization_code`: the code, its PKCE
 * verifier, the redirect URI and the client, all non-empty. `resource`
 * (RFC 8707) is optional; an empty one is still a `resource` sent.
 */
export const OAuthAuthorizationCodeTokenRequest = z.object({
  code: z.string().min(1),
  code_verifier: z.string().min(1),
  redirect_uri: z.string().min(1),
  client_id: z.string().min(1),
  resource: z.string().optional()
});

export type OAuthAuthorizationCodeTokenRequest = z.infer<typeof OAuthAuthorizationCodeTokenRequest>;

/** A token request with `grant_type=refresh_token`: the token and the client, both non-empty. */
export const OAuthRefreshTokenRequest = z.object({
  refresh_token: z.string().min(1),
  client_id: z.string().min(1),
  resource: z.string().optional()
});

export type OAuthRefreshTokenRequest = z.infer<typeof OAuthRefreshTokenRequest>;

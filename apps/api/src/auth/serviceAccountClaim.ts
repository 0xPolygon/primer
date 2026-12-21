/**
 * Which claim of the ID token from the token endpoint (issuer, audience, expiry, nonce and signature checked) marks a principal as a service account.
 * Both parts are deployment configuration: a group name in one identity provider is
 * not the claim another one emits.
 */
export interface ServiceAccountClaimSetting {
  /** The ID token claim to read, for example `groups`. */
  claim: string;
  /** The value that means "service account": the claim itself, or one element of it. */
  value: string;
}

/**
 * True only when the claim is exactly the configured string, or an array that holds
 * exactly that string. Comparison is exact: no trimming, no case folding, no splitting.
 * Anything else, including a missing claim, is false, so a malformed token can never
 * flag a principal.
 */
export function claimMarksServiceAccount(
  value: unknown,
  setting: ServiceAccountClaimSetting | undefined,
): boolean {
  if (!setting) return false;
  if (typeof value === 'string') return value === setting.value;
  if (Array.isArray(value)) return value.some((item) => item === setting.value);
  return false;
}

/**
 * SERVICE_ACCOUNT_CLAIM and SERVICE_ACCOUNT_CLAIM_VALUE are set together or not at all.
 * A half-set pair would silently flag nobody (or, worse, be read as a different intent),
 * so it fails at startup. An empty or whitespace-only name or value fails too: an empty value
 * would match an empty claim, and a name or value of spaces can match nothing an identity
 * provider sends, which would flag nobody without saying so. The value that passes is kept as
 * given, and later matched exactly.
 */
export function parseServiceAccountClaimSetting(env: {
  SERVICE_ACCOUNT_CLAIM?: string | undefined;
  SERVICE_ACCOUNT_CLAIM_VALUE?: string | undefined;
}): ServiceAccountClaimSetting | undefined {
  const claim = env.SERVICE_ACCOUNT_CLAIM;
  const value = env.SERVICE_ACCOUNT_CLAIM_VALUE;
  if (claim === undefined && value === undefined) return undefined;
  if (claim === undefined || value === undefined) {
    throw new Error(
      'SERVICE_ACCOUNT_CLAIM and SERVICE_ACCOUNT_CLAIM_VALUE must be set together: set both or neither.',
    );
  }
  if (claim.trim() === '' || value.trim() === '') {
    throw new Error(
      'SERVICE_ACCOUNT_CLAIM and SERVICE_ACCOUNT_CLAIM_VALUE must not be empty or blank: unset both to flag nobody at sign-in.',
    );
  }
  return { claim, value };
}

const BASE_SCOPE = 'openid profile email';

// RFC 6749 section 3.3: scope-token = 1*( %x21 / %x23-5B / %x5D-7E )
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * The scope requested at sign-in: the fixed base, plus the space-separated tokens of
 * OKTA_EXTRA_SCOPES. Extras can only be added, so `openid` is always requested.
 */
export function buildOktaScope(extraScopes: string | undefined): string {
  const extras = (extraScopes ?? '').split(' ').filter((token) => token !== '');
  for (const token of extras) {
    if (!SCOPE_TOKEN.test(token)) {
      throw new Error(
        `OKTA_EXTRA_SCOPES holds a token that is not a valid OAuth scope token: ${JSON.stringify(token)}.`,
      );
    }
  }
  return [BASE_SCOPE, ...extras].join(' ');
}

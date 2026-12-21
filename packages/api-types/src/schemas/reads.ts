import { z } from 'zod';

/**
 * The `email` query parameter of `GET /api/users/lookup`. It is trimmed and
 * must then be non-empty; an absent parameter is refused like a blank one.
 */
export const UserLookupEmail = z.string().trim().min(1);

export type UserLookupEmail = z.infer<typeof UserLookupEmail>;

const RETURN_TO_BASE = 'http://return-to.invalid';
const RETURN_TO_ORIGIN = new URL(RETURN_TO_BASE).origin;

function sameOriginPath(value: string): string {
  if (!value.startsWith('/') || value.startsWith('//')) return '/';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (value[i] === '\\' || code < 0x20 || code === 0x7f) return '/';
  }
  let url: URL;
  try {
    url = new URL(value, RETURN_TO_BASE);
  } catch {
    return '/';
  }
  if (url.origin !== RETURN_TO_ORIGIN) return '/';
  const out = `${url.pathname}${url.search}${url.hash}`;
  if (out.startsWith('//') || out.startsWith('/\\')) return '/';
  return out;
}

/**
 * The `return_to` query parameter of the sign-in routes: where the browser
 * goes after signing in. Only a path on this origin is kept. The value is read
 * with the URL parser against a placeholder origin and kept only if it stays on
 * that origin; the normalised path is then returned, and checked again, because
 * normalising can produce a path that begins with two slashes. A value
 * containing a backslash or a control character, and anything else (an absent
 * value, an absolute URL, a protocol-relative `//host` URL), becomes `/`. It
 * is never refused.
 */
export const ReturnTo = z.string().transform(sameOriginPath).catch('/');

export type ReturnTo = z.infer<typeof ReturnTo>;

/**
 * The query of `GET /auth/callback`, where the identity provider sends the
 * browser back: an authorization `code` and the `state` it was given, both
 * required and non-empty.
 */
export const AuthCallbackQuery = z.object({
  code: z.string().min(1),
  state: z.string().min(1)
});

export type AuthCallbackQuery = z.infer<typeof AuthCallbackQuery>;

/**
 * An `Authorization: Bearer <token>` header, parsed to the token with the
 * surrounding whitespace removed. The scheme is matched exactly as `Bearer`
 * followed by one space; any other header does not parse.
 */
export const BearerAuthorization = z
  .string()
  .startsWith('Bearer ')
  .transform((header) => header.slice('Bearer '.length).trim());

export type BearerAuthorization = z.infer<typeof BearerAuthorization>;

// `<id>; label="<label>"`. A quoted label admits no bare `"`, so two header
// values (joined with ", " by fetch) never match.
const PRIMER_AGENT_RE = /^([A-Za-z0-9._:-]{1,64});\s*label="((?:[^"\\]|\\.)*)"$/;

/**
 * A `Primer-Agent: <id>; label="<label>"` header, already decoded to text and
 * trimmed, parsed to the agent's id and its label with backslash escapes
 * removed. The label is as sent: the server still normalises it for display.
 * A header that is not exactly one such value does not parse.
 */
export const PrimerAgentHeader = z
  .string()
  .trim()
  .transform((value, ctx) => {
    const match = PRIMER_AGENT_RE.exec(value);
    if (!match) {
      ctx.addIssue({ code: 'custom', message: 'expected one `<id>; label="<label>"` value' });
      return z.NEVER;
    }
    return { id: match[1], label: match[2].replace(/\\(.)/g, '$1') };
  });

export type PrimerAgentHeader = z.infer<typeof PrimerAgentHeader>;

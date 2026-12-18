import { z } from 'zod';

/**
 * The `email` query parameter of `GET /api/users/lookup`. It is trimmed and
 * must then be non-empty; an absent parameter is refused like a blank one.
 */
export const UserLookupEmail = z.string().trim().min(1);

export type UserLookupEmail = z.infer<typeof UserLookupEmail>;

/**
 * The `return_to` query parameter of the sign-in routes: where the browser
 * goes after signing in. Only a path on this origin is kept. Anything else,
 * including an absent value, an absolute URL and a protocol-relative `//host`
 * URL, becomes `/`, so the parameter can never redirect off the site. It is
 * never refused.
 */
export const ReturnTo = z
  .string()
  .refine((path) => path.startsWith('/') && !path.startsWith('//'))
  .catch('/');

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

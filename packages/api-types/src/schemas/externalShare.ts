import { z } from 'zod';

/**
 * The body of `POST /api/share/:shareToken/request-code`. The email is trimmed
 * first and must then be at most 320 characters and contain an `@`; this is a
 * plausibility check only, since the address is matched against the share's
 * recipients afterwards. Unknown keys are stripped.
 */
export const RequestExternalCodeRequest = z.object({
  email: z.string().trim().max(320).includes('@')
});

export type RequestExternalCodeRequest = z.infer<typeof RequestExternalCodeRequest>;

/**
 * The body of `POST /api/share/:shareToken/verify`. Both fields are trimmed;
 * the email must then be non-empty and the code exactly six digits. Unknown
 * keys are stripped.
 */
export const VerifyExternalCodeRequest = z.object({
  email: z.string().trim().min(1),
  code: z.string().trim().regex(/^\d{6}$/)
});

export type VerifyExternalCodeRequest = z.infer<typeof VerifyExternalCodeRequest>;

/**
 * The body of `POST /api/documents/:docId/external-share/recipients`.
 *
 * The email is trimmed and lower-cased, then must be at most 320 characters,
 * with its first `@` neither the first nor the last character.
 *
 * `expiresInDays` is lenient on purpose: anything other than a positive number
 * (a string, zero, a negative number, `null`) reads as absent, and the server
 * applies its default (90 days) rather than refusing the request. A positive
 * number is rounded down by the server and capped at 365. `z.custom` is used
 * instead of `z.number()` because `z.number()` refuses `Infinity`, which a body
 * such as `1e999` parses to and the server has always capped to 365.
 */
export const AddExternalRecipientRequest = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(320)
    .refine((email) => {
      const at = email.indexOf('@');
      return at >= 1 && at !== email.length - 1;
    }),
  expiresInDays: z
    .custom<number>((value) => typeof value === 'number')
    .refine((days) => days > 0)
    .optional()
    .catch(undefined)
});

export type AddExternalRecipientRequest = z.infer<typeof AddExternalRecipientRequest>;

/**
 * The body of `POST /api/documents/:docId/external-share/publish`: the id of a
 * version of the same document. Any string is accepted here; a string that
 * does not name a version of the document is refused by the route.
 */
export const PublishExternalShareRequest = z.object({
  versionId: z.string()
});

export type PublishExternalShareRequest = z.infer<typeof PublishExternalShareRequest>;

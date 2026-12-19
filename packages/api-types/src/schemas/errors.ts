import { z } from 'zod';

/**
 * The body of an error the `/api` REST routes return: a stable
 * machine-readable `error` code, plus an optional `message` meant for a
 * person. Clients branch on `error` (for example `not_latest_version`) and
 * show `message` when present. Unknown keys are stripped rather than refused,
 * so a client that parses with this schema keeps working when the server
 * adds a field.
 *
 * It does not cover every error body the server sends:
 * - OAuth bodies (`error_description`) and insufficient-scope bodies (`scope`)
 *   parse, but those extra keys are stripped, so a client needing them must
 *   read the raw body.
 * - The MCP transport's JSON-RPC errors (`error` is an object there) fail to
 *   parse.
 * - A `message` that is not a string (for example `null`) fails the whole
 *   parse. No route sends one today, but a reader should not rely on the
 *   parse to recover `error` from such a body.
 */
export const ApiErrorBody = z.object({
  error: z.string(),
  message: z.string().optional()
});

export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

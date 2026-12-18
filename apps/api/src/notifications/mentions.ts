import type { z } from 'zod';

import type { Refusal } from '../lib/validate.ts';

export const MAX_MENTIONS = 25;

export type ValidationResult =
  | { ok: true; mentions: string[] }
  | { ok: false; error: 'invalid_mention' | 'too_many_mentions'; message: string };

/**
 * The refusal for a comment write whose `mentions` the request schema refused,
 * or undefined when none of the schema's issues is under `mentions`. An issue
 * at `mentions` itself means it is not an array; a deeper one means an item
 * is not a non-empty string.
 */
export function mentionsRefusal(error: z.ZodError): Refusal | undefined {
  const issue = error.issues.find((i) => i.path[0] === 'mentions');
  if (issue === undefined) return undefined;
  return {
    status: 400,
    body: {
      error: 'invalid_mention',
      message: issue.path.length === 1 ? 'mentions must be an array' : 'mention ids must be non-empty strings'
    }
  };
}

/**
 * Cleans and validates the `mentions` of a comment write. The request schema
 * has already checked that it is an array of non-empty strings; this check
 * needs the known users, so it runs after the route's own lookups:
 *   - Tolerates undefined → returns [].
 *   - Rejects input over MAX_MENTIONS items (counted BEFORE dedup/self-removal
 *     so a request that submits 26 distinct ids is rejected even if 25 of them
 *     happen to be unique after cleaning).
 *   - Rejects unknown user IDs as 'invalid_mention'.
 *   - Silently removes the actor's own id and de-duplicates.
 */
export function validateAndCleanMentions(
  input: readonly string[] | undefined,
  actorUserId: string,
  knownUserIds: ReadonlySet<string>,
): ValidationResult {
  if (input === undefined) return { ok: true, mentions: [] };
  if (input.length > MAX_MENTIONS) {
    return {
      ok: false,
      error: 'too_many_mentions',
      message: `mentions must be ≤ ${MAX_MENTIONS}`,
    };
  }
  const seen = new Set<string>();
  for (const id of input) {
    if (!knownUserIds.has(id)) {
      return { ok: false, error: 'invalid_mention', message: `unknown user id: ${id}` };
    }
    if (id !== actorUserId) seen.add(id);
  }
  return { ok: true, mentions: [...seen] };
}

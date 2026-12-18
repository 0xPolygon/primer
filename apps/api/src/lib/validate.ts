import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';

import type { ApiErrorBody } from '@polygonlabs/primer-api-types';

/**
 * The response a call site sends when it refuses input. `B` is the body type
 * of the site's own refusal and defaults to `ApiErrorBody`; a route whose
 * clients expect another shape, such as the OAuth `{ error, error_description }`
 * bodies, names it (`Refusal<{ error: string; error_description: string }>`)
 * so the helper keeps those bytes exactly instead of forcing a cast.
 */
export interface Refusal<B extends object = ApiErrorBody> {
  status: ContentfulStatusCode;
  body: B;
}

export type Validated<T> = { ok: true; data: T } | { ok: false; response: Response };

/**
 * Parses `value` with `schema`. On failure, responds with the call site's own
 * refusal, so moving a route from hand checks to a schema does not change what
 * a refused client receives. `refusal` may be a function of the Zod error for
 * a site that answers different problems differently.
 *
 * It parses with `safeParseAsync`, so a schema with an async refinement still
 * gets the route's own refusal instead of a thrown error and a framework 500.
 * That makes the call asynchronous: callers `await` it.
 *
 * This is called inside the handler, at the point where the handler reads its
 * input today, rather than as route middleware (zValidator): middleware would
 * answer 400 before a handler's own 404 or 403 checks run.
 */
export async function validate<S extends z.ZodType, B extends object = ApiErrorBody>(
  c: Context,
  {
    schema,
    value,
    refusal
  }: { schema: S; value: unknown; refusal: Refusal<B> | ((error: z.ZodError) => Refusal<B>) }
): Promise<Validated<z.output<S>>> {
  const result = await schema.safeParseAsync(value);
  if (result.success) return { ok: true, data: result.data };
  const { status, body } = typeof refusal === 'function' ? refusal(result.error) : refusal;
  return { ok: false, response: c.json(body, status) };
}

/**
 * Reads the request body as JSON and validates it. The body is read whatever
 * the Content-Type header says, as `c.req.json()` in the handlers does today;
 * Hono's json validator would instead treat a body sent without
 * `application/json` as `{}`. A body that is not JSON gets `malformed`.
 */
export async function validateJsonBody<S extends z.ZodType, B extends object = ApiErrorBody>(
  c: Context,
  {
    schema,
    malformed,
    invalid
  }: { schema: S; malformed: Refusal<B>; invalid: Refusal<B> | ((error: z.ZodError) => Refusal<B>) }
): Promise<Validated<z.output<S>>> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    return { ok: false, response: c.json(malformed.body, malformed.status) };
  }
  return await validate(c, { schema, value, refusal: invalid });
}

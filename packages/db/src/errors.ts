import postgres from 'postgres';

/** The unique violation a failed statement raised, read the one way the
 *  package reads driver errors: drizzle wraps the driver's error as `cause`,
 *  so the error itself and its cause are both looked at. Null for any other
 *  failure. Package-private: methods turn it into a named outcome. */
export function uniqueViolation(err: unknown): { constraint: string | undefined } | null {
  for (const candidate of [err, err instanceof Error ? err.cause : undefined]) {
    if (candidate instanceof postgres.PostgresError && candidate.code === '23505') {
      return { constraint: candidate.constraint_name };
    }
  }
  return null;
}

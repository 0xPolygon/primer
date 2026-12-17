import { ApiError } from './apiError.ts';

/** Mirrors MAX_SERVICE_ACCOUNT_NAME_LENGTH in apps/api/src/routes/serviceAccounts.ts. */
export const MAX_SERVICE_ACCOUNT_NAME_LENGTH = 64;

/**
 * Checks a service account name before it is sent. Returns the problem to
 * show, or null when the API will accept it. The API builds the account id
 * from the name's ASCII letters and digits, so a name needs at least one.
 * An empty field returns null: the form only disables its button then.
 */
export function serviceAccountNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (name.length === 0) return null;
  if (name.length > MAX_SERVICE_ACCOUNT_NAME_LENGTH) {
    return `Name must be 1–${MAX_SERVICE_ACCOUNT_NAME_LENGTH} characters.`;
  }
  if (!/[a-z0-9]/i.test(name.normalize('NFKD'))) {
    return 'Name must contain at least one letter (A–Z) or digit.';
  }
  return null;
}

/** Human-readable text for a failed POST /api/service-accounts. */
export function describeCreateServiceAccountError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'service_account_exists') {
      return 'A service account with this name already exists. Add a token to it, or pick another name.';
    }
    if (err.code === 'invalid_name') {
      return `Name must be 1–${MAX_SERVICE_ACCOUNT_NAME_LENGTH} characters, with at least one letter or digit.`;
    }
    if (err.code === 'forbidden') {
      return 'Only admins can create service accounts.';
    }
  }
  return 'Something went wrong. Please try again.';
}

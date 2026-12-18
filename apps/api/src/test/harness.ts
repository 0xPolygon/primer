export const CSRF_HEADERS = { 'x-primer-csrf': '1' } as const;

import type { AuthUser, createApp } from '../app.ts';

import { sessionProvenance } from '../lib/provenance.ts';

export type App = ReturnType<typeof createApp>;

/** Headers that simulate user `userId` plus the CSRF token. */
export function asUser(userId: string): Record<string, string> {
  return { 'x-mock-user-id': userId, 'x-primer-csrf': '1' };
}

export function asUserJson(userId: string): Record<string, string> {
  return { ...asUser(userId), 'content-type': 'application/json' };
}

/** A request user as a browser session resolves it. */
export function sessionUser(user: { id: string; email: string; displayName: string }): AuthUser {
  return { ...user, via: sessionProvenance(user.id) };
}

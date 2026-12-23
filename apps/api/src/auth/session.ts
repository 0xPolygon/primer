import type { Database } from '@primer/db';

import { randomBytes } from 'node:crypto';

export const SESSION_TTL_MS = Number(process.env.SESSION_TTL_DAYS ?? '14') * 24 * 60 * 60 * 1000;

const REFRESH_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionCreate {
  sessions: Database['sessions'];
  userId: string;
  userAgent: string | null;
}

export interface SessionCreated {
  id: string;
  expiresAt: Date;
}

function newSessionId(): string {
  return randomBytes(32).toString('hex');
}

export async function createSession(input: SessionCreate): Promise<SessionCreated> {
  const id = newSessionId();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await input.sessions.createSession({ id, userId: input.userId, expiresAt, userAgent: input.userAgent });
  return { id, expiresAt };
}

/** Whether a session expiring at `expiresAt` is due to slide. */
export function sessionDueToSlide(expiresAt: Date): boolean {
  return expiresAt.getTime() - Date.now() < REFRESH_THRESHOLD_MS;
}

/**
 * Slide the expiry forward when less than REFRESH_THRESHOLD_MS remains.
 * Updates last_seen_at every call. Returns the expiry afterwards.
 */
export async function refreshSessionIfStale({
  sessions,
  sessionId,
}: {
  sessions: Database['sessions'];
  sessionId: string;
}): Promise<Date | null> {
  return sessions.refreshSessionIfStale({
    sessionId,
    thresholdSecs: REFRESH_THRESHOLD_MS / 1000,
    ttlSecs: SESSION_TTL_MS / 1000,
  });
}

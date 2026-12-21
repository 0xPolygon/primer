import type { Database } from '@primer/db';

import { randomBytes } from 'node:crypto';

export const VIEWER_COOKIE_NAME = 'primer_ext_sid';
export const VIEWER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, no sliding refresh

export interface ViewerContext {
  sessionId: string;
  recipient: { id: string; email: string; firstViewedAt: Date | null; addedBy: string };
  share: { id: string; documentId: string; publishedVersionId: string | null };
  document: { id: string; title: string };
}

export async function createViewerSession(
  externalShares: Database['externalShares'],
  recipientId: string,
  userAgent: string | null,
): Promise<{ id: string; expiresAt: Date }> {
  const id = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + VIEWER_SESSION_TTL_MS);
  await externalShares.createViewerSession({ id, recipientId, expiresAt, userAgent });
  return { id, expiresAt };
}

/**
 * Validate the entire chain in one query: session unexpired, recipient not
 * revoked/expired, share matches the token in the URL and is not revoked,
 * document not soft-deleted. Any broken link → null → viewer bounced to the
 * OTP screen. This is what makes revocation immediate.
 */
export async function lookupViewerSession(
  externalShares: Database['externalShares'],
  id: string,
  shareToken: string,
): Promise<ViewerContext | null> {
  return externalShares.lookupViewerSession({ sessionId: id, shareToken });
}

export async function deleteSessionsForRecipient(
  externalShares: Database['externalShares'],
  recipientId: string,
): Promise<void> {
  await externalShares.deleteSessionsForRecipient({ recipientId });
}

export async function deleteSessionsForShare(externalShares: Database['externalShares'], shareId: string): Promise<void> {
  await externalShares.deleteSessionsForShare({ shareId });
}

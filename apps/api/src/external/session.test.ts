
import { seedDocumentRow, seedExternalRecipientRow, seedExternalShareRow, setDocumentDeletedAt, setRecipientTimes, setShareRevokedAt, setViewerSessionExpiresAt } from '@primer/db/testing';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect } from 'vitest';

import { getTestDatabase } from '../testing/database.ts';
import { createViewerSession, VIEWER_SESSION_TTL_MS } from './session.ts';
import { generateShareToken } from './tokens.ts';

const db = getTestDatabase();

interface Chain { docId: string; shareId: string; shareToken: string; recipientId: string }

async function createChain(): Promise<Chain> {
  const docId = uuidv7();
  await seedDocumentRow({ database: db, id: docId, title: 'Deck', uploaderId: 'mock-user-1' });
  const shareId = uuidv7();
  const shareToken = generateShareToken();
  await seedExternalShareRow({ database: db, id: shareId, documentId: docId, shareToken, createdBy: 'mock-user-1' });
  const recipientId = uuidv7();
  await seedExternalRecipientRow({ database: db,
    id: recipientId, shareId, email: 'client@example.com', addedBy: 'mock-user-1',
    expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
  });
  return { docId, shareId, shareToken, recipientId };
}

describe('external viewer sessions', () => {
  it('VIEWER_SESSION_TTL_MS is pinned to 30 days', () => {
    expect(VIEWER_SESSION_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('creates and looks up a session through the full join chain', async () => {
    const ch = await createChain();
    const s = await createViewerSession(getTestDatabase().externalShares, ch.recipientId, 'vitest');
    const ctx = await getTestDatabase().externalShares.lookupViewerSession({ sessionId: s.id, shareToken: ch.shareToken });
    expect(ctx).not.toBeNull();
    expect(ctx!.recipient.email).toBe('client@example.com');
    expect(ctx!.share.documentId).toBe(ch.docId);
    expect(ctx!.share.publishedVersionId).toBeNull();
    expect(ctx!.document.title).toBe('Deck');
  });

  it('rejects a session presented against a different share token', async () => {
    const ch = await createChain();
    const s = await createViewerSession(getTestDatabase().externalShares, ch.recipientId, null);
    expect(await getTestDatabase().externalShares.lookupViewerSession({ sessionId: s.id, shareToken: generateShareToken() })).toBeNull();
  });

  it.each([
    ['expired session', async (ch: Chain, sid: string) =>
      setViewerSessionExpiresAt({ database: db, sessionId: sid, expiresAt: new Date(Date.now() - 1000) })],
    ['revoked recipient', async (ch: Chain) =>
      setRecipientTimes({ database: db, recipientId: ch.recipientId, revokedAt: new Date() })],
    ['expired recipient', async (ch: Chain) =>
      setRecipientTimes({ database: db, recipientId: ch.recipientId, expiresAt: new Date(Date.now() - 1000) })],
    ['revoked share', async (ch: Chain) =>
      setShareRevokedAt({ database: db, shareId: ch.shareId, revokedAt: new Date() })],
    ['soft-deleted document', async (ch: Chain) =>
      setDocumentDeletedAt({ database: db, documentId: ch.docId, deletedAt: new Date() })],
  ])('lookup dies on %s', async (_label, kill) => {
    const ch = await createChain();
    const s = await createViewerSession(getTestDatabase().externalShares, ch.recipientId, null);
    await kill(ch, s.id);
    expect(await getTestDatabase().externalShares.lookupViewerSession({ sessionId: s.id, shareToken: ch.shareToken })).toBeNull();
  });

  it('deleteSessionsForRecipient / ForShare remove sessions', async () => {
    const ch = await createChain();
    const s1 = await createViewerSession(getTestDatabase().externalShares, ch.recipientId, null);
    await getTestDatabase().externalShares.deleteSessionsForRecipient({ recipientId: ch.recipientId });
    expect(await getTestDatabase().externalShares.lookupViewerSession({ sessionId: s1.id, shareToken: ch.shareToken })).toBeNull();
    const s2 = await createViewerSession(getTestDatabase().externalShares, ch.recipientId, null);
    await getTestDatabase().externalShares.deleteSessionsForShare({ shareId: ch.shareId });
    expect(await getTestDatabase().externalShares.lookupViewerSession({ sessionId: s2.id, shareToken: ch.shareToken })).toBeNull();
  });
});

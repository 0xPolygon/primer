import type { Database } from '@primer/db';

import type { Storage } from '../storage/types.ts';

import { logger } from '../logger.ts';

export const RESTORE_WINDOW_DAYS = 30;

export interface PurgeReport {
  purgedDocumentIds: string[];
  purgedStorageKeys: string[];
  failedStorageKeys: { key: string; error: string }[];
  durationMs: number;
}

export async function purgeExpiredDocuments(deps: { storage: Storage; db: Database }): Promise<PurgeReport> {
  const startedAt = Date.now();
  const report: PurgeReport = {
    purgedDocumentIds: [],
    purgedStorageKeys: [],
    failedStorageKeys: [],
    durationMs: 0,
  };

  const candidates = await deps.db.purge.listExpiredDocumentIds({ restoreWindowDays: RESTORE_WINDOW_DAYS });

  for (const docId of candidates) {
    const versionRows = await deps.db.purge.listVersionStorageKeys({ documentId: docId });

    // Delete storage files first.
    for (const v of versionRows) {
      try {
        await deps.storage.delete(v.storageKey);
        report.purgedStorageKeys.push(v.storageKey);
      } catch (err) {
        report.failedStorageKeys.push({
          key: v.storageKey,
          error: (err as Error).message,
        });
        logger.warn({ docId, storageKey: v.storageKey, err }, 'purge: storage delete failed');
      }
    }

    // Delete the doc row; FK cascade removes versions / threads / comments / document_views.
    await deps.db.purge.hardDeleteDocument({ documentId: docId });
    report.purgedDocumentIds.push(docId);
    logger.info({ docId }, 'purge: document hard-deleted');
  }

  report.durationMs = Date.now() - startedAt;
  return report;
}

export interface SessionPurgeReport {
  deletedCount: number;
  durationMs: number;
}

const SESSION_GRACE_DAYS = 7;
const REVOKED_TOKEN_GRACE_DAYS = 30;

export async function purgeExpiredSessions(deps: { db: Database }): Promise<SessionPurgeReport> {
  const startedAt = Date.now();
  const deletedCount = await deps.db.purge.deleteExpiredSessions({ graceDays: SESSION_GRACE_DAYS });
  return { deletedCount, durationMs: Date.now() - startedAt };
}

export interface RevokedTokenPurgeReport {
  deletedCount: number;
  durationMs: number;
}

/**
 * A revoked key's row is its tombstone: `provision` refuses a revoked hash, so
 * deleting the row would let a repeated provisioning spec bring the key back.
 * Only keys that have also expired go; recreating one of those yields a dead key.
 * Keys that expired more than the grace period ago go too, revoked or not, so
 * routine rotation does not grow the key list without bound.
 */
export async function purgeRevokedTokens(deps: { db: Database }): Promise<RevokedTokenPurgeReport> {
  const startedAt = Date.now();
  const deletedCount = await deps.db.purge.deleteExpiredApiTokens({ graceDays: REVOKED_TOKEN_GRACE_DAYS });
  return { deletedCount, durationMs: Date.now() - startedAt };
}

export interface AuthStatePurgeReport {
  deletedCount: number;
  durationMs: number;
}

/** Expired consent transactions. */
export async function purgeExpiredAuthState(deps: { db: Database }): Promise<AuthStatePurgeReport> {
  const startedAt = Date.now();
  const deletedCount = await deps.db.purge.deleteExpiredConsentRequests();
  return {
    deletedCount,
    durationMs: Date.now() - startedAt,
  };
}

export function startPurgeInterval(deps: {
  storage: Storage;
  db: Database;
  intervalMs?: number;
}): () => Promise<void> {
  const intervalMs = deps.intervalMs ?? 60 * 60 * 1000;
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const tick = async () => {
    if (stopped) return;
    inFlight = (async () => {
      // Run each step independently so one failure doesn't block the others.
      let docReport: PurgeReport | null = null;
      let sessionReport: SessionPurgeReport | null = null;
      let revokedTokenReport: RevokedTokenPurgeReport | null = null;
      let authStateReport: AuthStatePurgeReport | null = null;
      try {
        docReport = await purgeExpiredDocuments({ storage: deps.storage, db: deps.db });
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeExpiredDocuments failed');
      }
      try {
        sessionReport = await purgeExpiredSessions({ db: deps.db });
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeExpiredSessions failed');
      }
      try {
        revokedTokenReport = await purgeRevokedTokens({ db: deps.db });
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeRevokedTokens failed');
      }
      try {
        authStateReport = await purgeExpiredAuthState({ db: deps.db });
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeExpiredAuthState failed');
      }
      if (
        (docReport && (docReport.purgedDocumentIds.length > 0 || docReport.failedStorageKeys.length > 0)) ||
        (sessionReport && sessionReport.deletedCount > 0) ||
        (revokedTokenReport && revokedTokenReport.deletedCount > 0) ||
        (authStateReport && authStateReport.deletedCount > 0)
      ) {
        logger.info(
          { docReport, sessionReport, revokedTokenReport, authStateReport },
          'purge interval: complete',
        );
      }
      inFlight = null;
    })();
    await inFlight;
  };

  const timer = setInterval(() => { void tick(); }, intervalMs);

  return async () => {
    stopped = true;
    clearInterval(timer);
    if (inFlight) await inFlight;
  };
}

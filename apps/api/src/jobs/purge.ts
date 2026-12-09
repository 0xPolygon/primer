import { sql, eq } from 'drizzle-orm';
import { db, sql as pg } from '../db/client.ts';
import { documents, versions } from '../db/schema.ts';
import { logger } from '../logger.ts';
import { deleteDoc } from '../live/hub-client.ts';
import type { Storage } from '../storage/types.ts';

export const RESTORE_WINDOW_DAYS = 30;

export interface PurgeReport {
  purgedDocumentIds: string[];
  purgedStorageKeys: string[];
  failedStorageKeys: { key: string; error: string }[];
  durationMs: number;
}

/** Arbitrary fixed bigint. One replica at a time purges expired documents. */
export const PURGE_LOCK_KEY = 7_412_001;

/**
 * Purges expired documents while holding a Postgres advisory lock, so any
 * number of API replicas (and the purge CLI) can run it at once: the one that
 * gets the lock purges, the others return an empty report. The lock lives on a
 * reserved connection and is released with it, even if this process dies.
 */
export async function purgeExpiredDocuments(deps: { storage: Storage }): Promise<PurgeReport> {
  const startedAt = Date.now();
  const empty: PurgeReport = { purgedDocumentIds: [], purgedStorageKeys: [], failedStorageKeys: [], durationMs: 0 };
  const lockConn = await pg.reserve();
  try {
    const [row] = await lockConn`SELECT pg_try_advisory_lock(${PURGE_LOCK_KEY}::bigint) AS locked`;
    if (!row?.locked) {
      logger.debug('purge: another instance holds the purge lock, skipping');
      return empty;
    }
    try {
      return await purgeLocked(deps, startedAt);
    } finally {
      await lockConn`SELECT pg_advisory_unlock(${PURGE_LOCK_KEY}::bigint)`;
    }
  } finally {
    lockConn.release();
  }
}

async function purgeLocked(deps: { storage: Storage }, startedAt: number): Promise<PurgeReport> {
  const report: PurgeReport = {
    purgedDocumentIds: [],
    purgedStorageKeys: [],
    failedStorageKeys: [],
    durationMs: 0,
  };

  const candidates = (await db.execute(sql`
    SELECT id, mode FROM documents
    WHERE deleted_at IS NOT NULL
      AND deleted_at < now() - make_interval(days => ${RESTORE_WINDOW_DAYS})
    ORDER BY deleted_at ASC
  `)) as unknown as { id: string; mode: string }[];

  for (const { id: docId, mode } of candidates) {
    // Erase a live document's room first: if y/hub is unreachable the row
    // stays, and the next purge round retries, rather than losing the only
    // pointer to it.
    if (mode === 'live') {
      try {
        await deleteDoc(docId);
      } catch (err) {
        logger.warn({ docId, err }, 'purge: live document delete failed; retrying next round');
        continue;
      }
    }

    const versionRows = await db
      .select({ storageKey: versions.storageKey, originalKey: versions.originalKey })
      .from(versions)
      .where(eq(versions.documentId, docId));
    const keys = versionRows.flatMap((v) => (v.originalKey ? [v.storageKey, v.originalKey] : [v.storageKey]));

    // Delete storage files first.
    for (const key of keys) {
      try {
        await deps.storage.delete(key);
        report.purgedStorageKeys.push(key);
      } catch (err) {
        report.failedStorageKeys.push({
          key,
          error: (err as Error).message,
        });
        logger.warn({ docId, storageKey: key, err }, 'purge: storage delete failed');
      }
    }

    // Delete the doc row; FK cascade removes versions / threads / comments / document_views.
    await db.delete(documents).where(eq(documents.id, docId));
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
const DEVICE_AUTH_GRACE_DAYS = 1;
const REVOKED_TOKEN_GRACE_DAYS = 30;

function extractDeletedCount(result: unknown): number {
  if (result && typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    if (typeof obj.count === 'number') return obj.count;
    if (typeof obj.rowCount === 'number') return obj.rowCount;
  }
  return 0;
}

export async function purgeExpiredSessions(): Promise<SessionPurgeReport> {
  const startedAt = Date.now();
  const result = (await db.execute(sql`
    DELETE FROM sessions
    WHERE expires_at < now() - make_interval(days => ${SESSION_GRACE_DAYS})
  `)) as unknown;
  // Drizzle's underlying driver may surface rowCount via different keys.
  const deletedCount = extractDeletedCount(result);
  return { deletedCount, durationMs: Date.now() - startedAt };
}

export interface DeviceAuthPurgeReport {
  deletedCount: number;
  durationMs: number;
}

export async function purgeStaleDeviceAuthorizations(): Promise<DeviceAuthPurgeReport> {
  const startedAt = Date.now();
  const result = (await db.execute(sql`
    DELETE FROM device_authorizations
    WHERE expires_at < now() - make_interval(days => ${DEVICE_AUTH_GRACE_DAYS})
  `)) as unknown;
  const deletedCount = extractDeletedCount(result);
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
 */
export async function purgeRevokedTokens(): Promise<RevokedTokenPurgeReport> {
  const startedAt = Date.now();
  const result = (await db.execute(sql`
    DELETE FROM api_tokens
    WHERE revoked_at IS NOT NULL
      AND revoked_at < now() - make_interval(days => ${REVOKED_TOKEN_GRACE_DAYS})
      AND expires_at IS NOT NULL AND expires_at < now()
  `)) as unknown;
  const deletedCount = extractDeletedCount(result);
  return { deletedCount, durationMs: Date.now() - startedAt };
}

export interface AuthStatePurgeReport {
  deletedCount: number;
  durationMs: number;
}

/** Expired consent transactions and spent rate-limit windows (`hit` resets a spent window anyway). */
export async function purgeExpiredAuthState(): Promise<AuthStatePurgeReport> {
  const startedAt = Date.now();
  const requests = await db.execute(sql`DELETE FROM oauth_consent_requests WHERE expires_at < now()`);
  const buckets = await db.execute(sql`DELETE FROM rate_limit_buckets WHERE reset_at < now()`);
  return {
    deletedCount: extractDeletedCount(requests) + extractDeletedCount(buckets),
    durationMs: Date.now() - startedAt,
  };
}

export function startPurgeInterval(deps: {
  storage: Storage;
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
      let deviceAuthReport: DeviceAuthPurgeReport | null = null;
      let revokedTokenReport: RevokedTokenPurgeReport | null = null;
      let authStateReport: AuthStatePurgeReport | null = null;
      try {
        docReport = await purgeExpiredDocuments({ storage: deps.storage });
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeExpiredDocuments failed');
      }
      try {
        sessionReport = await purgeExpiredSessions();
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeExpiredSessions failed');
      }
      try {
        deviceAuthReport = await purgeStaleDeviceAuthorizations();
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeStaleDeviceAuthorizations failed');
      }
      try {
        revokedTokenReport = await purgeRevokedTokens();
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeRevokedTokens failed');
      }
      try {
        authStateReport = await purgeExpiredAuthState();
      } catch (err) {
        logger.error({ err }, 'purge interval: purgeExpiredAuthState failed');
      }
      if (
        (docReport && (docReport.purgedDocumentIds.length > 0 || docReport.failedStorageKeys.length > 0)) ||
        (sessionReport && sessionReport.deletedCount > 0) ||
        (deviceAuthReport && deviceAuthReport.deletedCount > 0) ||
        (revokedTokenReport && revokedTokenReport.deletedCount > 0) ||
        (authStateReport && authStateReport.deletedCount > 0)
      ) {
        logger.info(
          { docReport, sessionReport, deviceAuthReport, revokedTokenReport, authStateReport },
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

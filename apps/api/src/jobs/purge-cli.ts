import '../env.ts';
import { createDatabase } from '@primer/db';

import { logger } from '../logger.ts';
import { storageFromEnv } from '../storage/fromEnv.ts';
import { purgeExpiredDocuments } from './purge.ts';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required');
}
// Purging records no events, so there is nothing to publish after commit.
const db = createDatabase({ url: databaseUrl, onCommittedEvents: () => undefined });

const { storage } = storageFromEnv();
const report = await purgeExpiredDocuments({ storage, db });
await db.close();
logger.info({ report }, 'purge-cli complete');
process.exit(report.failedStorageKeys.length > 0 ? 1 : 0);

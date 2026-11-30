import '../env.ts';
import { reindexLiveSweep } from '../live/search.ts';
import { logger } from '../logger.ts';

const report = await reindexLiveSweep();
logger.info({ report }, 'reindex-live-cli complete');
process.exit(report.failed > 0 ? 1 : 0);

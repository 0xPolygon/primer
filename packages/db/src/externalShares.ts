import { and, eq, isNull } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { externalShares } from './schema.ts';

export interface ExternalSharesModule {
  /** True when the document has a share that is not revoked. */
  hasActiveShare(params: { documentId: string }): Promise<boolean>;
}

export function createExternalSharesModule({ db }: DatabaseInternals): ExternalSharesModule {
  return {
    async hasActiveShare({ documentId }) {
      const rows = await db
        .select({ id: externalShares.id })
        .from(externalShares)
        .where(and(eq(externalShares.documentId, documentId), isNull(externalShares.revokedAt)))
        .limit(1);
      return rows.length > 0;
    },
  };
}

import { eq } from 'drizzle-orm';

import type { DatabaseInternals } from '../internal.ts';

import { oauthClients } from '../schema.ts';

/** A registered OAuth client. */
export interface OAuthClient {
  id: string;
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  tokenEndpointAuthMethod: string;
  createdAt: Date;
}

export interface OAuthClientsModule {
  /** The client with this public id; null when there is none. */
  getClient(params: { clientId: string }): Promise<OAuthClient | null>;
  /** Stores a client whose ids the caller chose, then reads it back. */
  createClient(params: {
    id: string;
    clientId: string;
    clientName: string;
    redirectUris: string[];
    grantTypes: string[];
    tokenEndpointAuthMethod: string;
  }): Promise<OAuthClient>;
}

const clientColumns = {
  id: oauthClients.id,
  clientId: oauthClients.clientId,
  clientName: oauthClients.clientName,
  redirectUris: oauthClients.redirectUris,
  grantTypes: oauthClients.grantTypes,
  tokenEndpointAuthMethod: oauthClients.tokenEndpointAuthMethod,
  createdAt: oauthClients.createdAt,
};

export function createOAuthClientsModule({ db }: DatabaseInternals): OAuthClientsModule {
  async function getClient({ clientId }: { clientId: string }): Promise<OAuthClient | null> {
    const [row] = await db.select(clientColumns).from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
    return row ?? null;
  }

  return {
    getClient,

    async createClient({ id, clientId, clientName, redirectUris, grantTypes, tokenEndpointAuthMethod }) {
      await db.insert(oauthClients).values({ id, clientId, clientName, redirectUris, grantTypes, tokenEndpointAuthMethod });
      const row = await getClient({ clientId });
      if (!row) throw new Error('createClient failed to read back inserted row');
      return row;
    },
  };
}

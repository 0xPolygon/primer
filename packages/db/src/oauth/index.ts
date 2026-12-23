import type { DatabaseInternals } from '../internal.ts';
import type { OAuthClientsModule } from './clients.ts';
import type { OAuthConsentRequestsModule } from './consentRequests.ts';
import type { OAuthGrantsModule } from './grants.ts';
import type {
  OAuthAccessTokensModule,
  OAuthCodesModule,
  OAuthRefreshTokensModule,
  OAuthTokensModule,
} from './tokens.ts';

import { createOAuthClientsModule } from './clients.ts';
import { createOAuthConsentRequestsModule } from './consentRequests.ts';
import { createOAuthGrantsModule } from './grants.ts';
import {
  createOAuthAccessTokensModule,
  createOAuthCodesModule,
  createOAuthRefreshTokensModule,
  createOAuthTokensModule,
} from './tokens.ts';

export interface OAuthModule {
  clients: OAuthClientsModule;
  consentRequests: OAuthConsentRequestsModule;
  grants: OAuthGrantsModule;
  codes: OAuthCodesModule;
  accessTokens: OAuthAccessTokensModule;
  refreshTokens: OAuthRefreshTokensModule;
  tokens: OAuthTokensModule;
}

export function createOAuthModule(internals: DatabaseInternals): OAuthModule {
  return {
    clients: createOAuthClientsModule(internals),
    consentRequests: createOAuthConsentRequestsModule(internals),
    grants: createOAuthGrantsModule(internals),
    codes: createOAuthCodesModule(internals),
    accessTokens: createOAuthAccessTokensModule(internals),
    refreshTokens: createOAuthRefreshTokensModule(internals),
    tokens: createOAuthTokensModule(internals),
  };
}

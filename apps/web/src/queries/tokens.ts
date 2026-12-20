import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  AuthorizationSummary,
  CreateServiceAccountRequest,
  CreateTokenRequest,
  UpdateAuthorizationRequest,
} from '@polygonlabs/primer-api-types';

import {
  AuthorizationsListResponse,
  CreateServiceAccountResponse,
  CreateTokenResponse,
  ServiceAccountsListResponse,
} from '@polygonlabs/primer-api-types';

import { parseApiError } from '../lib/apiError.ts';
import { api } from '../lib/fetch.ts';

async function createToken(path: string, body: CreateTokenRequest): Promise<CreateTokenResponse> {
  const res = await api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`create failed: ${res.status} ${text}`);
  }
  return CreateTokenResponse.parse(await res.json());
}

async function revokeToken(path: string): Promise<void> {
  const res = await api(path, { method: 'DELETE' });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`revoke failed: ${res.status} ${text}`);
  }
}

/** API keys and OAuth grants for the signed-in person, as one list. */
export function useAuthorizations() {
  return useQuery({
    queryKey: ['authorizations'],
    queryFn: async (): Promise<AuthorizationsListResponse> => {
      const res = await api('/api/authorizations');
      if (!res.ok) throw new Error(`authorizations fetch failed: ${res.status}`);
      return AuthorizationsListResponse.parse(await res.json());
    },
    refetchOnWindowFocus: false,
  });
}

export function useCreateToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: CreateTokenRequest) => createToken('/api/tokens', req),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['authorizations'] });
    },
  });
}

type AuthorizationRef = Pick<AuthorizationSummary, 'kind' | 'id'>;
const authorizationPath = (a: AuthorizationRef) => `/api/authorizations/${encodeURIComponent(a.kind)}/${encodeURIComponent(a.id)}`;

export function useRevokeAuthorization() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: AuthorizationRef) => revokeToken(authorizationPath(a)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['authorizations'] });
    },
  });
}

/** Renames a key or grant, or narrows a grant's scopes (never widens). */
export function useUpdateAuthorization() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ kind, id, ...body }: AuthorizationRef & UpdateAuthorizationRequest) => {
      const res = await api(authorizationPath({ kind, id }), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`update failed: ${res.status}`);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['authorizations'] });
    },
  });
}

// Service accounts (Claude, Glean, other AI tools) and their tokens — admin
// only. Pass `enabled: me.isAdmin` so non-admins never fire a request that
// would 403. One query holds every account with its tokens.
const SERVICE_ACCOUNTS_KEY = ['service-accounts'] as const;

export function useServiceAccounts(enabled: boolean) {
  return useQuery({
    queryKey: SERVICE_ACCOUNTS_KEY,
    queryFn: async (): Promise<ServiceAccountsListResponse> => {
      const res = await api('/api/service-accounts');
      if (!res.ok) throw new Error(`service accounts fetch failed: ${res.status}`);
      return ServiceAccountsListResponse.parse(await res.json());
    },
    enabled,
    refetchOnWindowFocus: false,
  });
}

/** Rejects with an ApiError, so the form can explain `service_account_exists`. */
export function useCreateServiceAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (req: CreateServiceAccountRequest): Promise<CreateServiceAccountResponse> => {
      const res = await api('/api/service-accounts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(req),
      });
      if (!res.ok) throw await parseApiError(res);
      return CreateServiceAccountResponse.parse(await res.json());
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: SERVICE_ACCOUNTS_KEY });
    },
  });
}

function serviceAccountTokensPath(accountId: string): string {
  return `/api/service-accounts/${encodeURIComponent(accountId)}/tokens`;
}

export function useCreateServiceAccountToken(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: CreateTokenRequest) => createToken(serviceAccountTokensPath(accountId), req),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: SERVICE_ACCOUNTS_KEY });
    },
  });
}

export function useRevokeServiceAccountToken(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) =>
      revokeToken(`${serviceAccountTokensPath(accountId)}/${encodeURIComponent(tokenId)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: SERVICE_ACCOUNTS_KEY });
    },
  });
}

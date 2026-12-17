import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ApiTokensListResponse,
  CreateServiceAccountRequest,
  CreateServiceAccountResponse,
  CreateTokenRequest,
  CreateTokenResponse,
  ServiceAccountsListResponse,
} from '@polygonlabs/primer-api-types';
import { api } from '../lib/fetch.ts';
import { parseApiError } from '../lib/apiError.ts';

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
  return (await res.json()) as CreateTokenResponse;
}

async function revokeToken(path: string): Promise<void> {
  const res = await api(path, { method: 'DELETE' });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`revoke failed: ${res.status} ${text}`);
  }
}

export function useApiTokens() {
  return useQuery({
    queryKey: ['tokens'],
    queryFn: async (): Promise<ApiTokensListResponse> => {
      const res = await api('/api/tokens');
      if (!res.ok) throw new Error(`tokens fetch failed: ${res.status}`);
      return (await res.json()) as ApiTokensListResponse;
    },
    refetchOnWindowFocus: false,
  });
}

export function useCreateToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: CreateTokenRequest) => createToken('/api/tokens', req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tokens'] });
    },
  });
}

export function useRevokeToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => revokeToken(`/api/tokens/${encodeURIComponent(id)}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['tokens'] });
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
      return (await res.json()) as ServiceAccountsListResponse;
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
      return (await res.json()) as CreateServiceAccountResponse;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: SERVICE_ACCOUNTS_KEY });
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
      qc.invalidateQueries({ queryKey: SERVICE_ACCOUNTS_KEY });
    },
  });
}

export function useRevokeServiceAccountToken(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tokenId: string) =>
      revokeToken(`${serviceAccountTokensPath(accountId)}/${encodeURIComponent(tokenId)}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: SERVICE_ACCOUNTS_KEY });
    },
  });
}

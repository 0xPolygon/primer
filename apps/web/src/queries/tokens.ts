import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ApiTokensListResponse,
  AuthorizationsListResponse,
  AuthorizationSummary,
  CreateTokenRequest,
  CreateTokenResponse,
} from '@polygonlabs/primer-api-types';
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
  return (await res.json()) as CreateTokenResponse;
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
      return (await res.json()) as AuthorizationsListResponse;
    },
    refetchOnWindowFocus: false,
  });
}

export function useCreateToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: CreateTokenRequest) => createToken('/api/tokens', req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['authorizations'] });
    },
  });
}

type AuthorizationRef = Pick<AuthorizationSummary, 'kind' | 'id'>;
const authorizationPath = (a: AuthorizationRef) => `/api/authorizations/${a.kind}/${encodeURIComponent(a.id)}`;

export function useRevokeAuthorization() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: AuthorizationRef) => revokeToken(authorizationPath(a)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['authorizations'] });
    },
  });
}

export function useRenameAuthorization() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ label, ...a }: AuthorizationRef & { label: string }) => {
      const res = await api(authorizationPath(a), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label }),
      });
      if (!res.ok) throw new Error(`rename failed: ${res.status}`);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['authorizations'] });
    },
  });
}

// Service-account (Claude) tokens — admin only. Pass `enabled: me.isAdmin`
// so non-admins never fire a request that would 403.
export function useServiceTokens(enabled: boolean) {
  return useQuery({
    queryKey: ['service-tokens'],
    queryFn: async (): Promise<ApiTokensListResponse> => {
      const res = await api('/api/service-tokens');
      if (!res.ok) throw new Error(`service tokens fetch failed: ${res.status}`);
      return (await res.json()) as ApiTokensListResponse;
    },
    enabled,
    refetchOnWindowFocus: false,
  });
}

export function useCreateServiceToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: CreateTokenRequest) => createToken('/api/service-tokens', req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['service-tokens'] });
    },
  });
}

export function useRevokeServiceToken() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => revokeToken(`/api/service-tokens/${encodeURIComponent(id)}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['service-tokens'] });
    },
  });
}

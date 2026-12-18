import type {
  ApiTokenScope,
  CreateServiceAccountResponse,
  CreateTokenResponse,
  ServiceAccountSummary,
} from '@polygonlabs/primer-api-types';

import type { createApp } from '../app.ts';

import { asUserJson } from '../test/harness.ts';

type App = ReturnType<typeof createApp>;

/**
 * Creates a service account through the admin API, as `adminId` (who must be
 * on the app's admin allowlist). Throws unless the API answers 201.
 */
export async function createServiceAccount(
  app: App,
  adminId: string,
  name: string,
): Promise<ServiceAccountSummary> {
  const res = await app.request('/api/service-accounts', {
    method: 'POST',
    headers: asUserJson(adminId),
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) {
    throw new Error(`createServiceAccount failed: ${res.status} ${await res.text()}`);
  }
  return ((await res.json()) as CreateServiceAccountResponse).serviceAccount;
}

/** Mints a scoped token for a service account, as `adminId`. Throws unless 201. */
export async function mintServiceAccountToken(
  app: App,
  adminId: string,
  accountId: string,
  scopes: readonly ApiTokenScope[],
  name = 'test-token',
): Promise<CreateTokenResponse> {
  const res = await app.request(`/api/service-accounts/${accountId}/tokens`, {
    method: 'POST',
    headers: asUserJson(adminId),
    body: JSON.stringify({ name, scopes }),
  });
  if (res.status !== 201) {
    throw new Error(`mintServiceAccountToken failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as CreateTokenResponse;
}

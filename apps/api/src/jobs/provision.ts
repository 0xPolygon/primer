import type { ConsentScope } from '@polygonlabs/primer-api-types';

/** Ensures a principal (person or service account) and optionally one scoped
 *  key exist; safe to repeat. Stub: lane S fills it (plan Task 9). */
export interface ProvisionSpec {
  principal:
    | { issuer: string; subject: string; email: string; name: string }
    | { service: string; email: string; name: string };
  key?: {
    sha256: string;
    prefix: string;
    label: string;
    scopes: ConsentScope[] | 'full';
    expiresAt?: string | null;
  };
}

export interface ProvisionResult {
  principalId: string;
  keyId?: string;
  changed: boolean;
}

export async function provision(_spec: ProvisionSpec): Promise<ProvisionResult> {
  throw new Error('provision: not implemented');
}

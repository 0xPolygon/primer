// Long-lived connections (event streams) authenticate once and then stay open.
// Every handler that removes credentials or access calls recheckAccess, so
// matching connections re-resolve their credentials and close when they fail,
// on every replica (Postgres NOTIFY).
// Stub: lane O fills the bodies (plan Task 5); the signatures are final.

/** Which open connections to recheck: those on a document, of a user, opened
 *  with one bearer credential (its sha-256 hex), or through one OAuth grant. */
export type AccessMatch =
  | { documentId: string }
  | { userId: string }
  | { credentialHash: string }
  | { grantId: string };

/** What a watched connection is keyed by. */
export type AccessKey = { userId: string; credentialHash?: string; documentId?: string; grantId?: string };

/** Registers one open connection; `recheck` re-resolves and re-authorises it,
 *  closing it when either fails. Returns the unregister function. */
export function watchAccess(_key: AccessKey, _recheck: () => void): () => void {
  return () => undefined;
}

/** Called after a credential or access is removed. Never throws: the change
 *  it follows has already been made. */
export async function recheckAccess(_match: AccessMatch): Promise<void> {}

/** LISTENs for rechecks from other replicas. Returns the stop function. */
export function startAccessListener(): () => void {
  return () => undefined;
}

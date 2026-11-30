// placeholder: Lane A owns this file. Same exports as the interface in
// docs/superpowers/plans/2026-11-30-chunk2-live-docs-lanes.md; replaced when Lane A merges.

export type HubAttribution = { source: 'human' | 'ai'; actorId: string; runId?: string };

export function hubRoom(documentId: string): string {
  return `${process.env.HUB_ORG ?? 'primer'}/${documentId}`;
}

const notWired = (): never => {
  throw new Error('hub-client placeholder: Lane A provides the y/hub client');
};

/** The document as a garbage-collected Yjs v14 update. */
export async function getDocState(_documentId: string): Promise<Uint8Array> {
  return notWired();
}
export async function patchDoc(_documentId: string, _update: Uint8Array, _by: HubAttribution): Promise<void> {
  return notWired();
}
export async function rollbackRun(_documentId: string, _runId: string): Promise<void> {
  return notWired();
}
export async function deleteDoc(_documentId: string): Promise<void> {
  return notWired();
}
export async function recheckAccess(_documentId: string): Promise<void> {
  return notWired();
}

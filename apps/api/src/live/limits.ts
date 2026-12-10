import * as Y from '@y/y';

/** Raised when a live-document call is over a per-pod limit; callers answer 429. */
export class LiveLimitError extends Error {
  readonly status = 429;
  /** `retryable`: busy slots pass; a document over the byte cap stays over it. */
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'LiveLimitError';
  }
}

function intEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** The most bytes of a live document one call decodes (`LIVE_MAX_DOC_BYTES`, default 16 MiB). */
export function maxDocBytes(): number {
  return intEnv('LIVE_MAX_DOC_BYTES', 16 * 1024 * 1024);
}

/** Concurrent transforms per pod (`LIVE_MAX_TRANSFORMS`, default 4). */
export function maxTransforms(): number {
  return intEnv('LIVE_MAX_TRANSFORMS', 4);
}

// A plain counter, not a queue: nothing waits, so no state outlives a request.
let active = 0;

/** Runs `fn` in one of the pod's transform slots, or refuses when all are busy. */
export async function withTransformSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= maxTransforms()) throw new LiveLimitError('Too many live-document edits are running on this server; retry shortly.', true);
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
  }
}

/** Refuses an edit whose result is over the byte cap, before it is sent: the
 *  fetched state merged with the edit's update, as y/hub will serve it. */
export function checkEditResult(state: Uint8Array, update: Uint8Array): void {
  const bytes = Y.mergeUpdates([state, update] as Uint8Array<ArrayBuffer>[]).byteLength;
  if (bytes > maxDocBytes()) {
    throw new LiveLimitError(`This edit would make the document ${bytes} bytes, over the ${maxDocBytes()}-byte limit.`, false);
  }
}

/** Refuses a document state over the byte cap, before anything decodes it. */
export function checkDocBytes(update: Uint8Array): void {
  if (update.byteLength > maxDocBytes()) {
    throw new LiveLimitError(`This document is ${update.byteLength} bytes, over the ${maxDocBytes()}-byte limit for edits and reads.`, false);
  }
}

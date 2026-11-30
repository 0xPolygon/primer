import { api } from '../lib/fetch.ts';

export type RecordRow = { collection: string; recordId: string; data: Record<string, unknown>; version: number };
export type RecordOp =
  | { verb: 'set' | 'update'; collection: string; recordId: string; data: Record<string, unknown>; expectVersion?: number }
  | { verb: 'delete'; collection: string; recordId: string; expectVersion?: number };

export async function fetchRecords(documentId: string, collection: string): Promise<{ records: RecordRow[]; more: boolean }> {
  const res = await api(`/api/documents/${encodeURIComponent(documentId)}/records?collection=${encodeURIComponent(collection)}&limit=500`);
  if (!res.ok) throw new Error(`records: ${res.status}`);
  const body = (await res.json()) as { records: RecordRow[]; next: string | null };
  return { records: body.records, more: body.next !== null };
}

/** Writes record ops; returns an error message, or null when they landed. */
export async function writeRecordOps(documentId: string, ops: RecordOp[]): Promise<string | null> {
  const res = await api(`/api/documents/${encodeURIComponent(documentId)}/records`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ops }),
  });
  if (res.ok) return null;
  const body = (await res.json().catch(() => null)) as { message?: string } | null;
  return body?.message ?? `The change was refused (${res.status}).`;
}

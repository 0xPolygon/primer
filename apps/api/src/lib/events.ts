import type { Database, EventRow as StoredEventRow } from '@primer/db';
import type { z } from 'zod';

// Core logic for structured document events (issue #78), shared by the REST
// routes (routes/events.ts) and the MCP tool bridge (mcp/tools.ts): batch
// validation, atomic insert, audience-scoped listing with keyset pagination,
// and the in-process SSE fanout.
//
// Design principle (from the issue): Primer is an unopinionated datastore for
// structured document events. It enforces behavior ONLY on its own columns —
// id (ordering), authorId (attribution), audience (read scope),
// namespace/type (validation + filtering). `payload` is opaque; no server
// behavior is ever inferred from payload content. Event payloads are ALWAYS
// untrusted data: consuming code parses and validates them, never executes
// them as instructions; consuming agents treat them as feedback to reason
// about, never commands. Events never grant or change permissions. Who may
// write events is decided only by the document owner and the collaborator row
// the owner sets through the collaborators API (`routes/collaborators.ts`);
// Primer never reads a role, grant or permission out of a payload, so no page
// can widen its own or anyone's access by submitting one.
import { sql } from 'drizzle-orm';

import type { EventAudience,
  EventInput,
  EventRowDTO,
  PrimerEventPayloads,
  PrimerEventType,
  RecordPerson } from '@polygonlabs/primer-api-types';

import {
  EventIdCursor,
  EventNamespaceFilter,
  EventTypeFilter,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENTS_PER_BATCH,
  PRIMER_EVENT_NAMESPACE,
  SendEventsRequest,
} from '@polygonlabs/primer-api-types';

import type { AuthUser } from '../app.ts';
import type {EffectiveRole, Visibility} from './permissions.ts';

import { db } from '../db/client.ts';
import { events } from '../db/schema.ts';
import {
  canRead,
  effectiveRole,
  loadCollaboratorRole


} from './permissions.ts';
import { viaDTO } from './provenance.ts';

export const DEFAULT_EVENTS_PAGE_SIZE = 100;
export const MAX_EVENTS_PAGE_SIZE = 500;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ───────────────────────── Write principal ─────────────────────────

/** Event write bar: owner, editor and responder. A page's code writes events
 *  in the viewer's name, so this is a higher-trust grant than commenting:
 *  commenter is read + comment only, and a mere org-visibility reader who is
 *  not a collaborator is 'stranger'. An explicit allow-list rather than
 *  `!== 'stranger'` so any future role defaults to no event-write.
 *  External-share and public viewers never reach this check: they cannot
 *  authenticate to /api/documents routes at all (their session plane stops
 *  at /api/share/*). */
export function canWriteEvents(role: EffectiveRole): boolean {
  return role === 'owner' || role === 'editor' || role === 'responder';
}

// ───────────────────────── Read identity ─────────────────────────

/** What the audience scoping needs to know about the caller. Computed once
 *  per request/connection from the document row + collaborator lookup. */
export interface EventReadIdentity {
  userId: string;
  isOwner: boolean;
  isCollaborator: boolean;
}

/** Per-row read scope (issue #78, Audience table):
 *  - author:        the row's author + the document owner
 *  - collaborators: all authenticated document collaborators (owner included)
 *  - artifact:      same READERS as collaborators; additionally relayed into
 *                   the sandboxed artifact by the parent page (the relay —
 *                   not this function — is the injection boundary).
 *
 *  Commenters keep READ access to `collaborators`- and `artifact`-audience
 *  events (a deliberate requirement): consumers render the page from this
 *  data. Commenters lose event write only — see `canWriteEvents`. */
export function identityMayReadEvent(
  row: { audience: EventAudience; authorId: string },
  identity: EventReadIdentity,
): boolean {
  if (row.audience === 'author') {
    return identity.isOwner || row.authorId === identity.userId;
  }
  return identity.isOwner || identity.isCollaborator;
}

// ───────────────────────── Access gate ─────────────────────────
// Shared by the REST routes and the MCP tool bridge so both surfaces apply
// identical access rules.

export interface EventDocContext {
  id: string;
  uploaderId: string;
  visibility: Visibility;
}

export async function loadEventDocContext({
  documents,
  documentId,
}: {
  documents: Database['documents'];
  documentId: string;
}): Promise<EventDocContext | null> {
  if (!UUID_RE.test(documentId)) return null;
  const row = await documents.findById({ documentId });
  if (!row || row.deletedAt !== null) return null;
  return { id: row.id, uploaderId: row.uploaderId, visibility: row.visibility };
}

export type EventAccessGate =
  | { status: 'not_found' }
  | {
      status: 'ok';
      doc: EventDocContext;
      identity: EventReadIdentity;
      /** True when the caller may write events (owner, editor or responder). */
      mayWrite: boolean;
    };

/** Read gate: not_found (per existing route conventions) when the document
 *  doesn't exist, is deleted, or the caller can't see it at all. Returns the
 *  caller's read identity for per-row audience scoping. */
export async function gateEventAccess({
  documents,
  collaborators,
  documentId,
  userId,
}: {
  documents: Database['documents'];
  collaborators: Database['collaborators'];
  documentId: string;
  userId: string;
}): Promise<EventAccessGate> {
  const doc = await loadEventDocContext({ documents, documentId });
  if (!doc) return { status: 'not_found' };
  const collabRole = await loadCollaboratorRole(collaborators, documentId, userId);
  const eff = effectiveRole(
    { uploaderId: doc.uploaderId, visibility: doc.visibility },
    userId,
    collabRole,
  );
  if (!canRead(doc.visibility, eff)) return { status: 'not_found' };
  return {
    status: 'ok',
    doc,
    identity: {
      userId,
      isOwner: eff === 'owner',
      isCollaborator: collabRole !== null,
    },
    mayWrite: canWriteEvents(eff),
  };
}

/** Validates the optional versionId provenance filter: must be a version of
 *  THIS document, else bad_request. A version-filtered read is a provenance
 *  lens, never a complete partition of the stream. */
export async function validateVersionFilter({
  versions,
  documentId,
  raw,
}: {
  versions: Database['versions'];
  documentId: string;
  raw: string | undefined;
}): Promise<{ ok: true; versionId?: string } | { ok: false }> {
  if (raw === undefined) return { ok: true };
  if (!UUID_RE.test(raw)) return { ok: false };
  const foreign = await versions.findForeignIds({ documentId, versionIds: [raw] });
  if (foreign.length > 0) return { ok: false };
  return { ok: true, versionId: raw };
}

// ───────────────────────── Batch validation ─────────────────────────

/** `primer` and everything beneath it hold Primer's own events (D16): no
 *  client (page, REST or MCP) writes there. */
function isReservedNamespace(namespace: string): boolean {
  return namespace === PRIMER_EVENT_NAMESPACE || namespace.startsWith(`${PRIMER_EVENT_NAMESPACE}/`);
}

export interface ValidatedEvent {
  namespace: string;
  type: string;
  audience: EventAudience;
  /** The payload serialized for the insert (see `toValidatedEvents`). */
  payloadJson: string;
  payload: unknown;
  versionId: string | null;
}

export type BatchValidation =
  | { ok: true; events: ValidatedEvent[] }
  | { ok: false; message: string };

/** The text a refused batch answers with, chosen from the schema's issues in
 *  the order the checks were made by hand before the schema existed: the body's
 *  shape, then the batch size, then the first invalid event by index, and
 *  within it audience, namespace, reserved namespace, type, payload, versionId.
 *  Clients see the same message for the same bad batch as they did then.
 *  `input` is the raw body that was parsed: whether an event is an array is
 *  read from it, never from the library's message text. */
export function eventBatchRefusalMessage({ error, input }: { error: z.ZodError; input: unknown }): string {
  const issues = error.issues;
  const atBody = issues.find((i) => i.path.length === 0 || (i.path.length === 1 && i.code === 'invalid_type'));
  if (atBody) return 'body must be { events: [event…] }';
  if (issues.some((i) => i.path.length === 1 && i.code === 'too_small')) {
    return 'events must contain at least one event';
  }
  if (issues.some((i) => i.path.length === 1 && i.code === 'too_big')) {
    return `events must contain at most ${MAX_EVENTS_PER_BATCH} events`;
  }
  const indexOf = (i: z.core.$ZodIssue): number => (typeof i.path[1] === 'number' ? i.path[1] : Infinity);
  const first = Math.min(...issues.map(indexOf));
  const here = issues.filter((i) => indexOf(i) === first);
  const on = (key: string) => here.find((i) => i.path[2] === key);
  const reasonOf = (i: z.core.$ZodIssue): unknown => (i.code === 'custom' ? i.params?.reason : undefined);

  const whole = here.find((i) => i.path.length === 2);
  // An event that is an array passed the old `typeof === 'object'` check and
  // then failed on its missing audience; keep that answer.
  if (whole && !Array.isArray(rawEventAt({ input, index: first }))) return `events[${first}] must be an object`;
  if (whole || on('audience')) {
    return `events[${first}].audience is required and must be one of author|collaborators|artifact`;
  }
  const namespace = on('namespace');
  if (namespace && reasonOf(namespace) !== 'reserved') {
    return `events[${first}].namespace must be /-separated lowercase kebab segments (e.g. "example", "example/telemetry")`;
  }
  if (namespace) {
    return `events[${first}].namespace "${PRIMER_EVENT_NAMESPACE}" is reserved for Primer's own events`;
  }
  if (on('type')) return `events[${first}].type must be a single lowercase kebab name (e.g. "export")`;
  const payload = on('payload');
  if (payload && reasonOf(payload) === 'not_serializable') {
    return `events[${first}].payload is not JSON-serializable`;
  }
  if (payload && reasonOf(payload) === 'too_large') {
    return `events[${first}].payload exceeds ${MAX_EVENT_PAYLOAD_BYTES} serialized bytes`;
  }
  if (payload) return `events[${first}].payload is required (any JSON value)`;
  return `events[${first}].versionId must be a version uuid`;
}

/** The element at `events[index]` of a raw body, or undefined when the body
 *  has no events array. */
function rawEventAt({ input, index }: { input: unknown; index: number }): unknown {
  if (typeof input !== 'object' || input === null || !('events' in input)) return undefined;
  const events: unknown = input.events;
  return Array.isArray(events) ? events[index] : undefined;
}

/** Serializes each payload once for the insert. The schema has already
 *  checked that it serializes within the cap, and serializing the same value
 *  again gives the same text, so the cap and the stored value agree. */
export function toValidatedEvents(events: EventInput[]): ValidatedEvent[] {
  return events.map((e) => ({
    namespace: e.namespace,
    type: e.type,
    audience: e.audience,
    payloadJson: JSON.stringify(e.payload) ?? 'null',
    payload: e.payload,
    versionId: e.versionId ?? null,
  }));
}

/** Validates a whole batch (the MCP tool's arguments). All-or-nothing: any
 *  invalid event fails the batch and the caller inserts nothing. */
export function validateEventBatch(raw: unknown): BatchValidation {
  const parsed = SendEventsRequest.safeParse(raw);
  if (!parsed.success) return { ok: false, message: eventBatchRefusalMessage({ error: parsed.error, input: raw }) };
  return { ok: true, events: toValidatedEvents(parsed.data.events) };
}

// ───────────────────────── Insert (atomic batch) ─────────────────────────

/** An event row the way the server holds it. The audience column is validated
 *  on write, so the server's own rows carry the closed `EventAudience`; the
 *  wire type (`EventRowDTO`) is deliberately wider than what the server
 *  stores, so that clients keep reading when an audience is added. Only this
 *  type reaches the access check. */
export type EventRow = Omit<EventRowDTO, 'audience'> & { audience: EventAudience };

/** The wire shape of a stored event: `createdAt` in ISO text, `versionId`
 *  only when the writer declared it, and `via` without its principal. The
 *  routes, the MCP tool and the after-commit publish all map through this one
 *  function, so every surface answers with the same shape. */
export function rowToDTO(r: StoredEventRow): EventRow {
  const dto: EventRow = {
    id: r.id,
    documentId: r.documentId,
    authorId: r.authorId,
    audience: r.audience,
    namespace: r.namespace,
    type: r.type,
    payload: r.payload,
    createdAt: r.createdAt.toISOString(),
    via: viaDTO(r.via),
  };
  // Emitted only when the writer declared it (matches the wire contract's
  // optional field — consumers key on id, never on this).
  if (r.versionId !== null) dto.versionId = r.versionId;
  return dto;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function insertRows(
  tx: Tx,
  documentId: string,
  author: AuthUser,
  batch: Pick<ValidatedEvent, 'namespace' | 'type' | 'audience' | 'payloadJson' | 'versionId'>[],
): Promise<EventRow[]> {
  const viaJson = JSON.stringify(author.via);
  const rows: EventRow[] = [];
  for (const ev of batch) {
    const [row] = await tx
      .insert(events)
      .values({
        documentId,
        versionId: ev.versionId,
        authorId: author.id,
        audience: ev.audience,
        namespace: ev.namespace,
        type: ev.type,
        payload: sql`${ev.payloadJson}::jsonb`,
        via: sql`${viaJson}::jsonb`,
      })
      .returning({
        id: events.id,
        documentId: events.documentId,
        versionId: events.versionId,
        authorId: events.authorId,
        audience: events.audience,
        namespace: events.namespace,
        type: events.type,
        // Plain SQL keeps the value the driver parsed; the jsonb column's
        // decoder would parse a JSON-string payload a second time.
        payload: sql`${events.payload}`,
        createdAt: events.createdAt,
        via: events.via,
      });
    rows.push(rowToDTO(row));
  }
  return rows;
}

// ───────────────────────── The write record (D7) ─────────────────────────
// A change to who can see or do something, and every other write whose
// record no returned column carries, is recorded as one event in the
// server-only `primer` namespace, carrying `via`. Audience `author`: the
// acting principal and the document owner read it.

export interface ChangeRecord<T extends PrimerEventType = PrimerEventType> {
  documentId: string;
  /** The version the change concerns, when there is one. */
  versionId?: string;
  type: T;
  payload: PrimerEventPayloads[T];
}

/** A person as a record names them. */
export function recordPerson(u: { id: string; email: string; displayName: string }): RecordPerson {
  return { id: u.id, email: u.email, name: u.displayName };
}

export type RecordChange = <T extends PrimerEventType>(record: ChangeRecord<T>) => void;

/** Runs `fn` in a transaction and writes the records it adds in that same
 *  transaction, so a change never commits without its record. Open streams
 *  get the rows after commit. */
export async function transactionWithRecord<T>(
  author: AuthUser,
  fn: (tx: Tx, record: RecordChange) => Promise<T>,
): Promise<T> {
  let records: ChangeRecord[] = [];
  let written: EventRow[] = [];
  const value = await db.transaction(async (tx) => {
    records = [];
    written = [];
    const result = await fn(tx, (r) => {
      records.push(r as ChangeRecord);
    });
    for (const r of records) {
      written.push(
        ...(await insertRows(tx, r.documentId, author, [
          {
            namespace: PRIMER_EVENT_NAMESPACE,
            type: r.type,
            audience: 'author',
            payloadJson: JSON.stringify(r.payload),
            versionId: r.versionId ?? null,
          },
        ])),
      );
    }
    return result;
  });
  for (const row of written) publishDocEvents(row.documentId, [row]);
  return value;
}

// ───────────────────────── Filters ─────────────────────────

export interface EventFilters {
  /** Exact namespace, or the one glob form this API owns: a trailing `/*`
   *  matches the namespace and every sub-namespace beneath it. Unset reads
   *  every namespace except Primer's own (`primer` and beneath it), which a
   *  reader gets only by naming it, so clients that read before Primer
   *  wrote events see the same rows. */
  namespace?: string;
  /** Exact type. */
  type?: string;
}

export type FilterValidation = { ok: true; filters: EventFilters } | { ok: false; message: string };

/** Validates ?namespace= / ?type= query params (shared by list and stream —
 *  Pin 14 filter parity). Filters are bandwidth hygiene, never a correctness
 *  or security boundary — `audience` governs who may read. */
export function validateEventFilters(query: {
  namespace?: string;
  type?: string;
}): FilterValidation {
  const namespace = EventNamespaceFilter.optional().safeParse(query.namespace);
  if (!namespace.success) {
    return { ok: false, message: 'namespace must be exact (e.g. "example") or a subtree glob (e.g. "example/*")' };
  }
  const type = EventTypeFilter.optional().safeParse(query.type);
  if (!type.success) return { ok: false, message: 'type must be a single lowercase kebab name' };
  const filters: EventFilters = {};
  if (namespace.data !== undefined) filters.namespace = namespace.data;
  if (type.data !== undefined) filters.type = type.data;
  return { ok: true, filters };
}

/** In-memory mirror of the SQL filter — used by the SSE fanout so live rows
 *  and backlog rows pass the same test. */
export function eventMatchesFilters(
  row: { namespace: string; type: string },
  filters: EventFilters,
): boolean {
  if (filters.namespace !== undefined) {
    if (filters.namespace.endsWith('/*')) {
      const prefix = filters.namespace.slice(0, -2);
      if (row.namespace !== prefix && !row.namespace.startsWith(`${prefix}/`)) return false;
    } else if (row.namespace !== filters.namespace) {
      return false;
    }
  } else if (isReservedNamespace(row.namespace)) {
    return false;
  }
  if (filters.type !== undefined && row.type !== filters.type) return false;
  return true;
}

// ───────────────────────── since / page tokens ─────────────────────────

/** `since` is a fetch optimization, never a correctness boundary: ids are
 *  assigned before commit, so a row with a lower id can become visible after
 *  a higher id was already read (two writers committing out of assignment
 *  order). Consumers dedupe by id and either re-read with an overlap window
 *  or fetch the full filtered set — a late-committing lower id is picked up
 *  on a later poll, never silently skipped. */
export function parseSince(raw: string | undefined): { ok: true; since: number | null } | { ok: false } {
  const parsed = EventIdCursor.optional().safeParse(raw);
  if (!parsed.success) return { ok: false };
  return { ok: true, since: parsed.data ?? null };
}

const PAGE_TOKEN_PREFIX = 'v1:';

export function encodePageToken(lastId: number): string {
  return Buffer.from(`${PAGE_TOKEN_PREFIX}${lastId}`, 'utf8').toString('base64url');
}

export function decodePageToken(token: string): number | null {
  let decoded: string;
  try {
    decoded = Buffer.from(token, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (!decoded.startsWith(PAGE_TOKEN_PREFIX)) return null;
  const rest = decoded.slice(PAGE_TOKEN_PREFIX.length);
  if (!/^\d{1,18}$/.test(rest)) return null;
  return Number(rest);
}

// ───────────────────────── List query ─────────────────────────

export interface ListEventsArgs {
  events: Database['events'];
  documentId: string;
  identity: EventReadIdentity;
  filters: EventFilters;
  /** Highest id already consumed (from ?since, Last-Event-ID, or a page
   *  token) — the query returns rows with id strictly greater. */
  afterId: number | null;
  /** Optional provenance lens: only rows that DECLARED this version. Never a
   *  complete partition of the stream — consumers own version semantics. */
  versionId?: string;
  limit: number;
}

export interface ListEventsPage {
  rows: EventRow[];
  nextPageToken: string | null;
}

/** One bounded page of ascending-id rows the caller's identity may read,
 *  plus an opaque next-page token when more remain. */
export async function listEvents(args: ListEventsArgs): Promise<ListEventsPage> {
  const { documentId, identity, filters, afterId, versionId, limit } = args;
  const { rows: page, hasMore } = await args.events.listPage({
    documentId,
    identity,
    filters,
    afterId,
    versionId,
    limit,
  });
  return {
    rows: page.map(rowToDTO),
    nextPageToken: hasMore && page.length > 0 ? encodePageToken(page[page.length - 1].id) : null,
  };
}

// ───────────────────────── SSE fanout ─────────────────────────
// In-process fanout for the stream endpoint. Fine for the current
// single-node deployment; swap for Postgres LISTEN/NOTIFY if the API ever
// scales out horizontally.

export type DocEventListener = (row: EventRow) => void;

const listenersByDoc = new Map<string, Set<DocEventListener>>();

export function subscribeDocEvents(documentId: string, listener: DocEventListener): () => void {
  let set = listenersByDoc.get(documentId);
  if (!set) {
    set = new Set();
    listenersByDoc.set(documentId, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByDoc.get(documentId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByDoc.delete(documentId);
  };
}

/** Called after a batch commits — rows are already visible, so every
 *  listener that re-reads sees at least what it is being pushed. */
export function publishDocEvents(documentId: string, rows: EventRow[]): void {
  const set = listenersByDoc.get(documentId);
  if (!set) return;
  for (const listener of set) {
    for (const row of rows) listener(row);
  }
}

// ── Structured document events (issue #78) ────────────────────────────
//
// An append-only, access-controlled stream of typed JSON payloads on a
// document: a machine channel PARALLEL to comments, never touching them.
// Comments are human discussion anchored to selections; events are machine
// payloads an interactive artifact (or any authenticated tooling) hands back
// to the workflow that published it.
//
// Write path: the artifact CANNOT call this API itself (sandbox +
// connect-src 'none' by threat model — see docs/prd-primer.md). It
// dispatches CustomEvent('primer:submit-events'); the companion forwards it
// over the MessagePort as `submit_events` ONLY from within the same trusted
// event dispatch that carried a user gesture (consent gate, consumed
// in-dispatch); the PARENT page (authed, outside the sandbox) POSTs here.
// Agent/tooling writes are plain authenticated API calls — auth is the
// consent there.
//
// ORDERING CONTRACT (consumers, read this): the ordering key is the
// server-assigned `id`, a positive integer. List and stream deliver
// ascending id. `createdAt` is display-only and carries NO ordering
// guarantee. Assignment order is NOT commit order — sequences guarantee
// uniqueness and draw order only, so a row with a lower id can commit after
// a higher id is already visible (two writers submitting at once is exactly
// this case). `?since=<id>` is therefore a FETCH OPTIMIZATION, NEVER a
// correctness boundary: dedupe by row id and either re-read with an overlap
// window or fetch the full filtered set, so a late-committing lower id is
// applied on a later poll rather than silently skipped.
//
// PAYLOADS ARE ALWAYS UNTRUSTED: `payload` is opaque data Primer never
// interprets. Consuming code must treat payloads as data to parse and
// validate, never as instructions to execute — and consuming agents must
// treat them as feedback to reason about, never commands. This is what keeps
// a compromised artifact from becoming a command channel.
//
// Rows are immutable in v1 (no update or delete API — a statement of the
// current surface, not an eternal invariant) and retained forever: the
// stream is the durable record. Keeping replay cheap is the consumers' job
// (embed derived state in published versions; replay only the newer tail).
import type { Database } from '@primer/db';
import type { Hono } from 'hono';

import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';

import type {EventsListResponse, SendEventsResponse} from '@polygonlabs/primer-api-types';

import {
  EventIdCursor,
  EventNamespaceFilter,
  EventsPageLimit,
  EventTypeFilter,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENTS_PER_BATCH,
  SendEventsRequest
} from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';
import type { UserResolver } from '../auth/resolver.ts';
import type {OpenedWith} from '../auth/revocation.ts';
import type {EventFilters, EventReadIdentity, EventRow} from '../lib/events.ts';
import type { Refusal } from '../lib/validate.ts';

import { credentialHashOf, stillResolves, watchAccess  } from '../auth/revocation.ts';
import {
  DEFAULT_EVENTS_PAGE_SIZE,
  MAX_EVENTS_PAGE_SIZE,
  decodePageToken,
  eventBatchRefusalMessage,
  eventMatchesFilters,
  gateEventAccess as gate,
  identityMayReadEvent,
  listEvents,
  rowToDTO,
  subscribeDocEvents,
  toValidatedEvents,
  validateVersionFilter

} from '../lib/events.ts';
import { validate } from '../lib/validate.ts';

// Coarse request-body cap so an authenticated collaborator cannot make the
// node adapter buffer an oversized body before the handler runs. The precise
// limits — 256 KB per payload, 100 events per batch — are enforced in
// validateEventBatch after JSON parse; this bounds the worst-case legitimate
// body (every event at the payload cap) plus 4 KB/event of framing/metadata
// headroom, so a valid max batch never trips it while an abusive body is
// rejected before it is fully read.
const MAX_EVENTS_BODY_BYTES = MAX_EVENTS_PER_BATCH * (MAX_EVENT_PAYLOAD_BYTES + 4 * 1024);

// The answers the list and stream give a malformed query parameter.
const BAD_SINCE: Refusal = {
  status: 400,
  body: { error: 'bad_request', message: 'since must be a non-negative integer id' },
};
const BAD_NAMESPACE: Refusal = {
  status: 400,
  body: { error: 'bad_request', message: 'namespace must be exact (e.g. "example") or a subtree glob (e.g. "example/*")' },
};
const BAD_TYPE: Refusal = {
  status: 400,
  body: { error: 'bad_request', message: 'type must be a single lowercase kebab name' },
};
const BAD_LIMIT: Refusal = {
  status: 400,
  body: { error: 'bad_request', message: `limit must be 1..${MAX_EVENTS_PAGE_SIZE}` },
};

export interface EventRoutesDeps {
  db: Database;
  /** Re-resolves an open stream's credentials on a recheck (auth/revocation.ts). */
  resolver: UserResolver;
}

export function registerEventRoutes(app: Hono<{ Variables: AppVariables }>, deps: EventRoutesDeps): void {
  // ── Write: atomic batch ────────────────────────────────────────────
  // Body is uniformly { events: [event…] } — a single send is a batch of
  // one. Each event carries its own namespace/type/payload/audience
  // (audience REQUIRED — no default). The batch is all-or-nothing: one
  // transaction, array order, strictly increasing (not necessarily
  // contiguous) server-assigned ids, all visible together at commit; any
  // invalid event rejects the whole batch and inserts nothing. Response is
  // 201 { events: [row…] } in insertion order — the ids are the consumer's
  // dedupe keys and the echoed audience is how tooling asserts its write
  // landed with the intended scope.
  app.post('/api/documents/:documentId/events', bodyLimit({
    maxSize: MAX_EVENTS_BODY_BYTES,
    onError: (c) =>
      c.json(
        { error: 'payload_too_large', message: `request body exceeds ${MAX_EVENTS_BODY_BYTES} bytes` },
        413,
      ),
  }), async (c) => {
    const documentId = c.req.param('documentId');
    const user = c.get('user');
    const g = await gate({ documents: deps.db.documents, collaborators: deps.db.collaborators, documentId, userId: user.id });
    if (g.status === 'not_found') return c.json({ error: 'not_found' }, 404);
    // Tighter write principal (issue #78 security requirement 2): reading is
    // not enough — only the owner, editors and responders may write. A
    // commenter, or an org reader who is not a collaborator, can see the doc, so
    // 403 (not 404).
    if (!g.mayWrite) return c.json({ error: 'forbidden' }, 403);

    // The body is read here rather than through validateJsonBody because the
    // refusal message reads the raw body (see eventBatchRefusalMessage).
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_body', message: 'JSON parse failed' }, 400);
    }
    const parsed = await validate(c, {
      schema: SendEventsRequest,
      value: rawBody,
      refusal: (error) => ({
        status: 400,
        body: { error: 'bad_request', message: eventBatchRefusalMessage({ error, input: rawBody }) },
      }),
    });
    if (!parsed.ok) return parsed.response;
    const events = toValidatedEvents(parsed.data.events);
    const versionIds = events.flatMap((e) => (e.versionId === null ? [] : [e.versionId]));
    const foreign = await deps.db.versions.findForeignIds({ documentId, versionIds });
    if (foreign.length > 0) {
      return c.json(
        { error: 'bad_request', message: `versionId does not belong to this document: ${foreign[0]}` },
        400,
      );
    }

    const rows = await deps.db.events.insertBatch({ documentId, author: user, events });
    const body: SendEventsResponse = { events: rows.map(rowToDTO) };
    return c.json(body, 201);
  });

  // ── Read: token-paginated list ─────────────────────────────────────
  // Document-scoped by default (the document is the unit of the stream —
  // consumer state deliberately spans versions); optional ?versionId= is a
  // provenance lens over rows that DECLARED that version. ?namespace=
  // matches exactly or, with a trailing /*, the namespace and every
  // sub-namespace beneath it; ?type= is exact. Without ?namespace= the
  // read leaves out Primer's own `primer` rows; ask for them by name
  // (?namespace=primer or primer/*). Filters are bandwidth
  // hygiene, never a security boundary — audience governs who may read.
  // Returns a bounded page of ascending-id rows + an opaque nextPageToken;
  // follow it to exhaustion (page overlaps are harmless — dedupe by id).
  app.get('/api/documents/:documentId/events', async (c) => {
    const documentId = c.req.param('documentId');
    const user = c.get('user');
    const g = await gate({ documents: deps.db.documents, collaborators: deps.db.collaborators, documentId, userId: user.id });
    if (g.status === 'not_found') return c.json({ error: 'not_found' }, 404);

    const since = await validate(c, { schema: EventIdCursor.optional(), value: c.req.query('since'), refusal: BAD_SINCE });
    if (!since.ok) return since.response;
    const namespace = await validate(c, {
      schema: EventNamespaceFilter.optional(),
      value: c.req.query('namespace'),
      refusal: BAD_NAMESPACE,
    });
    if (!namespace.ok) return namespace.response;
    const type = await validate(c, { schema: EventTypeFilter.optional(), value: c.req.query('type'), refusal: BAD_TYPE });
    if (!type.ok) return type.response;
    const filters: EventFilters = {};
    if (namespace.data !== undefined) filters.namespace = namespace.data;
    if (type.data !== undefined) filters.type = type.data;
    const versionFilter = await validateVersionFilter({
      versions: deps.db.versions,
      documentId,
      raw: c.req.query('versionId'),
    });
    if (!versionFilter.ok) {
      return c.json({ error: 'bad_request', message: 'versionId must be a version of this document' }, 400);
    }

    let afterId: number | null = since.data ?? null;
    const pageToken = c.req.query('pageToken');
    if (pageToken !== undefined) {
      const fromToken = decodePageToken(pageToken);
      if (fromToken === null) {
        return c.json({ error: 'bad_request', message: 'pageToken is not a valid page token' }, 400);
      }
      // The token cursor always continues the same logical read, so it wins
      // over (is never less than) the original since.
      afterId = afterId === null ? fromToken : Math.max(afterId, fromToken);
    }

    const rawLimit = await validate(c, { schema: EventsPageLimit.optional(), value: c.req.query('limit'), refusal: BAD_LIMIT });
    if (!rawLimit.ok) return rawLimit.response;
    const limit = Math.min(rawLimit.data ?? DEFAULT_EVENTS_PAGE_SIZE, MAX_EVENTS_PAGE_SIZE);

    const page = await listEvents({
      events: deps.db.events,
      documentId,
      identity: g.identity,
      filters,
      afterId,
      versionId: versionFilter.versionId,
      limit,
    });
    const body: EventsListResponse = { events: page.rows, nextPageToken: page.nextPageToken };
    return c.json(body, 200);
  });

  // ── Read: SSE stream ───────────────────────────────────────────────
  // One SSE event per row, ascending id, same filters (?namespace / ?type —
  // exact or trailing-/* subtree) and the same per-audience read scope as
  // the list. Every event carries `id:` equal to the row id, so
  // EventSource's native reconnect resumes via Last-Event-ID; ?since is the
  // explicit form of the same resume hint. Periodic keepalive comments stop
  // idle proxies from killing the stream. Delivery is at-least-once:
  // duplicates and overlaps are legal by design — consumers dedupe by id per
  // the ordering contract at the top of this file.
  app.get('/api/documents/:documentId/events/stream', async (c) => {
    const documentId = c.req.param('documentId');
    const user = c.get('user');
    const g = await gate({ documents: deps.db.documents, collaborators: deps.db.collaborators, documentId, userId: user.id });
    if (g.status === 'not_found') return c.json({ error: 'not_found' }, 404);

    const since = await validate(c, { schema: EventIdCursor.optional(), value: c.req.query('since'), refusal: BAD_SINCE });
    if (!since.ok) return since.response;
    const namespace = await validate(c, {
      schema: EventNamespaceFilter.optional(),
      value: c.req.query('namespace'),
      refusal: BAD_NAMESPACE,
    });
    if (!namespace.ok) return namespace.response;
    const type = await validate(c, { schema: EventTypeFilter.optional(), value: c.req.query('type'), refusal: BAD_TYPE });
    if (!type.ok) return type.response;
    const filters: EventFilters = {};
    if (namespace.data !== undefined) filters.namespace = namespace.data;
    if (type.data !== undefined) filters.type = type.data;

    // Last-Event-ID (EventSource reconnect) and ?since are both resume
    // hints; take the highest. A malformed Last-Event-ID is ignored rather
    // than rejected — the browser sets it, not the caller.
    let resumeFrom: number | null = since.data ?? null;
    const lastEventId = EventIdCursor.safeParse(c.req.header('Last-Event-ID'));
    if (lastEventId.success) {
      const n = lastEventId.data;
      resumeFrom = resumeFrom === null ? n : Math.max(resumeFrom, n);
    }

    // The connect-time identity serves only the resume backlog. Live rows are
    // judged by the identity a fresh re-check returns for their own batch
    // (see `recheck` and `drain` below), never by a shared mutable value a
    // slower, older check could overwrite.
    const connectIdentity = g.identity;
    const keepaliveMs = Number(process.env.EVENTS_SSE_KEEPALIVE_MS ?? 25_000);
    // The credential the stream was opened with: every recheck re-resolves it,
    // so a revoked key, grant or session closes the stream.
    const headers = c.req.raw.headers;
    const authMethod = c.get('authMethod') ?? 'cookie';
    const opened: OpenedWith = {
      userId: user.id,
      authMethod,
      credentialHash: authMethod === 'bearer' ? credentialHashOf(headers.get('authorization')) : undefined,
    };
    const authorization = c.get('authorization');
    const grantId = authorization?.kind === 'oauth_grant' ? (authorization.id ?? undefined) : undefined;

    return streamSSE(c, async (stream) => {
      let closed = false;
      let releaseHold: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      // Ids already written to THIS connection. A set (rather than a
      // highest-id watermark) so a LIVE row whose id is lower than one
      // already sent — a late-committing concurrent writer, exactly the
      // case the ordering contract warns about — is still delivered rather
      // than silently dropped until the consumer's next overlap re-fetch.
      // Out-of-order delivery is harmless: consumers interpret rows by id,
      // never by arrival order, and duplicates are legal (EventSource's
      // Last-Event-ID may regress past such a row; the reconnect replay
      // that causes just re-delivers rows the consumer dedupes).
      const sent = new Set<number>();

      let unsubscribe: () => void = () => {};
      let unwatch: () => void = () => {};

      // Ends this connection from the server side: stop the keepalive, drop
      // the subscription, release the hold below, and close the response so
      // the client sees the stream end. Never throws: it runs on error paths
      // inside detached chains, where an escaping rejection would be
      // unhandled — and an unhandled rejection exits the process.
      const shutdown = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsubscribe();
        unwatch();
        releaseHold();
        try {
          await stream.close();
        } catch {
          // The client is already gone; nothing left to close.
        }
      };

      // Re-runs the same access gate the connection passed at connect time.
      // A stream lives as long as its connection, and keepalives hold that
      // open indefinitely, so a reader whose access was taken away (removed
      // collaborator, deleted document, a private doc they can no longer
      // read) would otherwise keep receiving rows. On failure the stream is
      // closed; on success the fresh identity replaces the old one, so an org
      // reader who lost their collaborator row stops receiving rows that only
      // collaborators may read. Fails CLOSED: if the check itself errors (a
      // database failover, say), the stream is shut down rather than left
      // open, and nothing is re-thrown. Returns the fresh identity rather than
      // storing it: checks can finish out of order, so each caller uses only
      // the answer to the check it started.
      const recheck = async (): Promise<EventReadIdentity | null> => {
        let fresh: Awaited<ReturnType<typeof gate>>;
        try {
          if (!(await stillResolves(deps.resolver, headers, opened, 'documents:read'))) {
            await shutdown();
            return null;
          }
          fresh = await gate({ documents: deps.db.documents, collaborators: deps.db.collaborators, documentId, userId: user.id });
        } catch {
          await shutdown();
          return null;
        }
        if (fresh.status === 'not_found') {
          await shutdown();
          return null;
        }
        return fresh.identity;
      };

      const sendRow = async (row: EventRow, identity: EventReadIdentity): Promise<void> => {
        if (closed) return;
        if (!eventMatchesFilters(row, filters)) return;
        if (!identityMayReadEvent(row, identity)) return;
        if (sent.has(row.id)) return;
        sent.add(row.id);
        await stream.writeSSE({ id: String(row.id), data: JSON.stringify(row) });
      };

      // Live rows go through one queue per connection, drained by a single
      // loop. Each pass takes every row queued so far, runs ONE fresh access
      // check — started after all of those rows arrived, so a check can never
      // vouch for a row published after a removal — and then sends them in
      // publish order. A burst of N rows therefore costs at most two checks
      // per open stream rather than N (a writer controls the burst size), and
      // rows are never reordered by checks finishing out of order. The batch
      // is judged by the identity its own check returned, so a slower check
      // that started earlier (the keepalive's, say) can never re-grant
      // access part-way through a batch.
      const liveQueue: EventRow[] = [];
      let draining = false;
      const drain = async (): Promise<void> => {
        if (draining) return;
        draining = true;
        try {
          while (!closed && liveQueue.length > 0) {
            const batch = liveQueue.splice(0);
            const batchIdentity = await recheck();
            if (batchIdentity === null) return;
            for (const row of batch) await sendRow(row, batchIdentity);
          }
        } catch {
          await shutdown();
        } finally {
          draining = false;
        }
      };
      // The drain starts on a microtask: a POST publishes all its rows in one
      // synchronous loop, so the whole POST lands in one batch and costs one
      // check per open stream.
      const enqueueLive = (row: EventRow): void => {
        if (closed) return;
        liveQueue.push(row);
        queueMicrotask(() => {
          void drain();
        });
      };

      // Live rows may arrive while the backlog query runs; hold them and
      // queue them after the backlog (sendRow's id guard dedupes the overlap).
      let backlogDone = false;
      const pending: EventRow[] = [];
      unsubscribe = subscribeDocEvents(documentId, (row) => {
        if (!backlogDone) {
          pending.push(row);
          return;
        }
        enqueueLive(row);
      });

      // The tick doubles as the access re-check, so a stream whose reader
      // lost access is closed even when no rows are being written (none can
      // be, for a deleted document). It skips while a drain pass is already
      // checking, and never overlaps itself.
      let tickChecking = false;
      const tick = async (): Promise<void> => {
        if (closed || draining || tickChecking) return;
        tickChecking = true;
        try {
          // The tick only needs ok / not-ok: it never hands its answer to
          // row delivery.
          if ((await recheck()) === null) return;
          // SSE comment line — invisible to EventSource, resets idle timers.
          if (!closed) await stream.write(`: keepalive\n\n`);
        } catch {
          await shutdown();
        } finally {
          tickChecking = false;
        }
      };
      const keepalive = setInterval(() => {
        void tick();
      }, keepaliveMs);

      unwatch = watchAccess({ userId: user.id, documentId, credentialHash: opened.credentialHash, grantId }, () => {
        void recheck();
      });

      stream.onAbort(() => {
        closed = true;
        clearInterval(keepalive);
        unsubscribe();
        unwatch();
        releaseHold();
      });

      // Backlog replay when resuming (Last-Event-ID / ?since). Paginate to
      // exhaustion so a long-offline resume still catches up completely.
      if (resumeFrom !== null) {
        let afterId: number | null = resumeFrom;
        for (;;) {
          const page = await listEvents({
            events: deps.db.events,
            documentId,
            identity: connectIdentity,
            filters,
            afterId,
            limit: DEFAULT_EVENTS_PAGE_SIZE,
          });
          for (const row of page.rows) await sendRow(row, connectIdentity);
          if (page.nextPageToken === null) break;
          afterId = page.rows[page.rows.length - 1].id;
        }
      }
      backlogDone = true;
      for (const row of pending.splice(0)) enqueueLive(row);

      // Hold the stream open until the client goes away or a re-check
      // closes it.
      await held;
    });
  });
}

import { z } from 'zod';

// The limits live beside the schemas built from them. index.ts re-exports
// them under the same names; defining them there instead would make this
// module and index.ts import each other, and the schemas below would then
// read the limits before index.ts had set them.

/** `namespace` is hierarchical: `/`-separated lowercase kebab segments
 *  (`example`, `example/telemetry`). Namespace MEANING is the consumers' domain —
 *  the server validates shape only and never infers behavior from it. */
export const EVENT_NAMESPACE_RE = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/;
/** `type` is a single name within a namespace (`export`, `verdict`). */
export const EVENT_TYPE_RE = /^[a-z0-9][a-z0-9-]*$/;
export const MAX_EVENT_NAMESPACE_LENGTH = 128;
export const MAX_EVENT_TYPE_LENGTH = 64;
/** Serialized (UTF-8) size cap per event payload. */
export const MAX_EVENT_PAYLOAD_BYTES = 256 * 1024;
/** Maximum events per POST batch (the batch cap is Primer's to own). */
export const MAX_EVENTS_PER_BATCH = 100;

/** Primer's own events live in this namespace. Only the server writes there
 *  (or beneath it); a client write is refused. */
export const PRIMER_EVENT_NAMESPACE = 'primer';

const VERSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_ID_RE = /^\d{1,18}$/;

function isReservedNamespace(namespace: string): boolean {
  return namespace === PRIMER_EVENT_NAMESPACE || namespace.startsWith(`${PRIMER_EVENT_NAMESPACE}/`);
}

/**
 * Why an event's payload was refused, carried in the issue's `params` so a
 * caller can tell the cases apart without reading Zod's message text.
 */
export type EventPayloadIssue = 'not_serializable' | 'too_large';

/**
 * One event as submitted by a writer. Each event in a batch carries its own
 * namespace, type, payload and audience; `audience` is required, with no
 * default, because every writer is code that can state its intent.
 * `versionId` is optional write-time provenance (the version that was the
 * entry point when the row was written), and `null` means the same as
 * leaving it out. `payload` is any JSON value, at most
 * `MAX_EVENT_PAYLOAD_BYTES` once serialized; Primer never interprets it.
 * A namespace in `primer` or beneath it is refused: only the server writes
 * there. Unknown keys are stripped.
 */
export const EventInput = z.object({
  audience: z.enum(['author', 'collaborators', 'artifact']),
  namespace: z
    .string()
    .max(MAX_EVENT_NAMESPACE_LENGTH)
    .regex(EVENT_NAMESPACE_RE)
    .refine((namespace) => !isReservedNamespace(namespace), { params: { reason: 'reserved' } }),
  type: z.string().max(MAX_EVENT_TYPE_LENGTH).regex(EVENT_TYPE_RE),
  payload: z
    .unknown()
    .superRefine((payload, ctx) => {
      let json: string;
      try {
        json = JSON.stringify(payload) ?? 'null';
      } catch {
        ctx.addIssue({ code: 'custom', params: { reason: 'not_serializable' satisfies EventPayloadIssue } });
        return;
      }
      if (new TextEncoder().encode(json).length > MAX_EVENT_PAYLOAD_BYTES) {
        ctx.addIssue({ code: 'custom', params: { reason: 'too_large' satisfies EventPayloadIssue } });
      }
    })
    .nonoptional(),
  versionId: z.string().regex(VERSION_ID_RE).nullish()
});

export type EventInput = z.infer<typeof EventInput>;

/**
 * The body of `POST /api/documents/:id/events`: uniformly a batch, so a
 * single send is a batch of one, of 1 to `MAX_EVENTS_PER_BATCH` events. The
 * batch is all-or-nothing: any invalid event rejects the whole batch.
 */
export const SendEventsRequest = z.object({
  events: z.array(EventInput).min(1).max(MAX_EVENTS_PER_BATCH)
});

export type SendEventsRequest = z.infer<typeof SendEventsRequest>;

/**
 * An event id given as a resume point: the `since` query parameter of the
 * events list and stream, and the stream's `Last-Event-ID` header. A
 * non-negative integer of at most 18 digits, parsed to a number.
 */
export const EventIdCursor = z.string().regex(EVENT_ID_RE).transform(Number);

/**
 * The `namespace` filter of the events list and stream: an exact namespace,
 * or a subtree glob (`example/*`) that matches the namespace and everything
 * beneath it. Filtering is bandwidth hygiene, never an access boundary.
 */
export const EventNamespaceFilter = z.string().refine((value) => {
  const base = value.endsWith('/*') ? value.slice(0, -2) : value;
  return base.length > 0 && base.length <= MAX_EVENT_NAMESPACE_LENGTH && EVENT_NAMESPACE_RE.test(base);
});

/** The `type` filter of the events list and stream: one exact type. */
export const EventTypeFilter = z.string().min(1).max(MAX_EVENT_TYPE_LENGTH).regex(EVENT_TYPE_RE);

/**
 * The `limit` query parameter of the events list: 1 to 4 digits, at least 1,
 * parsed to a number. The server caps it at its own page maximum.
 */
export const EventsPageLimit = z
  .string()
  .regex(/^\d{1,4}$/)
  .transform(Number)
  .refine((limit) => limit >= 1);

import { useCallback, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import type { EventInput, EventRowDTO } from '@polygonlabs/primer-api-types';
import type { OutboundProtocolMessage } from '../companion/protocol.ts';
import { EventsGrantPrompt } from '../components/EventsGrantPrompt.tsx';
import { useSendEvents } from '../queries/events.ts';
import { browserEventSourceFactory, createEventsFeed } from './eventsFeed.ts';
import { createGrantStore, decideSubmission, summarizeEnvelope, type GrantEnvelope, type GrantScope } from './eventsGrant.ts';
import { api } from './fetch.ts';

// First-submission grants (issue #78, security requirement 6): per
// (viewer, document, artifact content version), fronted by an in-memory map
// so a blocked localStorage degrades to per-page-load grants (more
// prompting, never less). Module-scoped so grants survive route remounts.
const eventsGrantStore = createGrantStore(typeof window !== 'undefined' ? window.localStorage : null);

interface PendingGrant {
  /** The held submission — forwarded verbatim on Allow, never anything else. */
  events: EventInput[];
  envelope: GrantEnvelope;
  /** Captured at hold time so an Allow can never bind the grant to a
   *  version the viewer navigated to while the prompt was open. */
  scope: GrantScope;
}

type Sender = (m: OutboundProtocolMessage) => void;

/**
 * Document events between Primer and an HTML page's frame (issue #78): the
 * read relay and the consent-gated submit path, the same for an immutable
 * version and a live page.
 *
 * - The read relay hydrates the visible list, holds an SSE subscription and
 *   forwards `artifact`-audience rows verbatim into the frame in coalesced
 *   batches. A new frame mount starts with fresh artifact state, so
 *   `replay` re-plays the accumulated rows as its initial batch. Delivery
 *   mechanics (reconnect resume via Last-Event-ID, overlap re-fetch on
 *   visibility regain) live in createEventsFeed.
 * - `submit` runs a `submit_events` batch through the first-submission grant
 *   (the prompt is `prompt`) before the authed POST, and acks the frame.
 * - Primer's own lifecycle rows go to `onDocChange`; `onResync` runs when the
 *   stream (re)starts and may have missed some.
 */
export function useArtifactEvents(opts: {
  docId: string | undefined;
  documentTitle: string;
  userId: string | undefined;
  /** The server's write bar (owner, editor, responder); undefined until known. */
  mayWrite: boolean | undefined;
  senderRef: MutableRefObject<Sender | null>;
  onDocChange?: (row: EventRowDTO) => void;
  onResync?: () => void;
}): {
  submit: (events: EventInput[], versionId: string | undefined) => void;
  replay: (sender: Sender) => void;
  dropHeld: () => void;
  prompt: ReactNode;
} {
  const { docId, senderRef } = opts;
  const relayedEventsRef = useRef<EventRowDTO[]>([]);
  const sendEventsMutation = useSendEvents(docId ?? '');
  // The ref is the authoritative "prompt open" flag: two submissions arriving
  // in the same render window must both see the hold, which React state alone
  // (stale in the closure until re-render) cannot guarantee.
  const [pendingGrant, setPendingGrant] = useState<PendingGrant | null>(null);
  const pendingGrantRef = useRef<PendingGrant | null>(null);
  const callbacks = useRef(opts);
  callbacks.current = opts;

  const ack = useCallback(
    (result: { ok: boolean; rows?: EventRowDTO[]; error?: string }) => senderRef.current?.({ type: 'submit_result', ...result }),
    [senderRef],
  );

  /** The authed POST + ack: runs only AFTER every consent layer (companion
   *  in-dispatch gate, protocol validation, first-submission grant). */
  const post = useCallback(
    (events: EventInput[]) => {
      sendEventsMutation
        .mutateAsync(events)
        .then((resp) => ack({ ok: true, rows: resp.events }))
        .catch((err: unknown) => ack({ ok: false, error: err instanceof Error ? err.message : 'submit failed' }));
    },
    [sendEventsMutation, ack],
  );

  useEffect(() => {
    if (!docId) return;
    relayedEventsRef.current = [];
    const feed = createEventsFeed({
      documentId: docId,
      onBatch: (rows) => {
        relayedEventsRef.current = relayedEventsRef.current.concat(rows);
        senderRef.current?.({ type: 'events', events: rows });
      },
      onDocChange: (row) => callbacks.current.onDocChange?.(row),
      onResync: () => callbacks.current.onResync?.(),
      fetchImpl: (url) => api(url),
      eventSourceFactory: browserEventSourceFactory,
    });
    void feed.start();
    const onVisibility = () => {
      if (!window.document.hidden) void feed.refresh();
    };
    window.document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.document.removeEventListener('visibilitychange', onVisibility);
      feed.stop();
    };
  }, [docId, senderRef]);

  const submit = useCallback(
    (events: EventInput[], versionId: string | undefined) => {
      // Stamp write-time provenance (the version being viewed) on events that
      // didn't declare their own: the artifact has no version awareness.
      const stamped = events.map((e) => (e.versionId !== undefined || !versionId ? e : { ...e, versionId }));
      const scope: GrantScope = { userId: callbacks.current.userId ?? '', documentId: docId ?? '', versionId: versionId ?? '' };
      const decision = decideSubmission({
        events: stamped,
        granted: eventsGrantStore.load(scope),
        promptOpen: pendingGrantRef.current !== null,
        mayWrite: callbacks.current.mayWrite,
      });
      if (decision === 'refuse_role') {
        // The viewer can see this page but their role does not let it submit
        // in their name: say so instead of prompting for consent that would
        // end in a bare "forbidden".
        ack({ ok: false, error: "forbidden: You can view this document but can't respond to it." });
      } else if (decision === 'refuse_pending') {
        // Exactly one submission may be held per prompt.
        ack({ ok: false, error: 'grant_pending: a submission is already awaiting the viewer’s decision' });
      } else if (decision === 'prompt') {
        const held: PendingGrant = { events: stamped, envelope: summarizeEnvelope(stamped), scope };
        pendingGrantRef.current = held;
        setPendingGrant(held);
      } else {
        post(stamped);
      }
    },
    [docId, ack, post],
  );

  const replay = useCallback((sender: Sender) => {
    if (relayedEventsRef.current.length > 0) sender({ type: 'events', events: relayedEventsRef.current });
  }, []);

  /** A remounted frame can no longer be acked or meaningfully granted: never
   *  carry a held submission across artifact versions. */
  const dropHeld = useCallback(() => {
    pendingGrantRef.current = null;
    setPendingGrant(null);
  }, []);

  const prompt = pendingGrant ? (
    <EventsGrantPrompt
      envelope={pendingGrant.envelope}
      documentTitle={opts.documentTitle}
      onAllow={() => {
        const held = pendingGrantRef.current;
        pendingGrantRef.current = null;
        setPendingGrant(null);
        if (!held) return;
        // Record the DISCLOSED tier, then forward exactly the held
        // submission — never anything that arrived since.
        eventsGrantStore.save(held.scope, held.envelope.required);
        post(held.events);
      }}
      onDeny={() => {
        pendingGrantRef.current = null;
        setPendingGrant(null);
        ack({ ok: false, error: 'grant_denied: the viewer declined to let this artifact submit events as them' });
      }}
    />
  ) : null;

  return { submit, replay, dropHeld, prompt };
}

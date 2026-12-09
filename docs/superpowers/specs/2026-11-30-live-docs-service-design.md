# Live documents on y/hub + BlockNote: design

Date: 2026-11-30. Status: draft for owner approval. Replaces the in-process live stack in #162.
Reviewed by Codex (gpt-6.2-sol), a builder check, and a Yjs-alternatives survey (all 2026-11-30).

## Why

#162 put real-time editing (Yjs 13 + BlockNote + Hocuspocus) inside the Primer API process. That forces one API
process (the prod pod is capped at 1 GiB), holds every open document in memory, and makes a crash followed by a
reconnect storm the main availability risk.

Daryl's review (#wg-primer, 2026-11-30) asked to keep Primer's core thin (events, auth, indexing, pointers to
documents) and serve live documents from a horizontally scaled service. Taylan agreed.

The owner wants Primer built for public-product scale, with the simplest architecture that will last. Long term it
should use BlockNote's own collaboration features rather than ours.

## Goals

- **Scale:** any number of stateless Primer API and y/hub instances. No downtime on a deploy or on losing a pod.
- **Live by default:** live editing is the default for new documents.
- **Agents are full editors:** they edit, comment, version, and undo their own run.
- **Immutable option:** an immutable document type keeps today's guarantees (uploaded versions, never edited in place).
- **Own as little as possible:** reuse BlockNote's features (versions, suggestions, comments UI) and y/hub's (sync, storage, history, attribution, rollback).

## Non-goals

- Whiteboards.
- Multi-region.
- Guarding agent edits against concurrent human typing. Edits merge character by character, as in Google Docs (owner, 2026-11-30).

## Anti-goals

- Any Primer API process holding a document in memory past one request.
- Two ways to store, version or suggest on a live document.
- Readers of an HTML page being able to change button or link text.

## Decisions (owner, 2026-11-30)

- **Core: Yjs.** Alternatives were reviewed and rejected:
  - Automerge 3 and Loro: weak or beta ProseMirror bindings, no BlockNote integration.
  - ProseMirror collab and ShareDB (OT): we would own sync, anchors and history ourselves.
  - Tiptap Cloud and Liveblocks: vendor lock-in for a public product.
  - Building our own: off the table.
- **Server: y/hub now**, on Yjs 14 (`@y/y`, release candidate). The owner accepts running the release candidate in prod.
- **Agent edits merge like Google Docs.** No revision check.
- **Live is the default. Immutable is chosen when a document is created**, and a document never switches type.
  "Make live" imports an immutable version into a new live document.
- **Land in a few large PRs.**

## Approaches considered (server)

| | Approach | Verdict |
|---|---|---|
| A | y/hub (Yjs 14 RC, AGPL or commercial, beta, one maintainer). Stateless: no Y.Doc held in memory. Has REST read/patch, attribution, history, rollback and permission rechecks. BlockNote's version history and suggestions target it. | **Chosen**: least code we own, and where BlockNote is heading |
| B | Standalone Hocuspocus cluster with Redis (Yjs 13, MIT, several maintainers). Each node holds its open docs in memory. Reuses most of #162's server code. | Rejected: we would keep owning versions and suggestions, and need a migration later |
| C | Live editing stays in the Primer API, with document-to-instance routing | Rejected: custom distributed-systems code; Daryl ruled this shape out |

## Where BlockNote is (checked 2026-11-30, v0.57.0)

| Feature | Status | Our use |
|---|---|---|
| Yjs 14 integration (`@blocknote/core/y`, `@y/prosemirror` v2) | Merged in July (#2739) and shipped | Adopt now |
| Version history (`YVersioningExtension` + sidebar on y/hub: preview, compare, rename, restore) | Shipped; rebuilt in Oct–Nov (#3090, #3229, breaking changes) | Adopt now. Replaces our checkpoint and version UI |
| Comments (`ThreadStore`) | Stable. #162 already uses it (`PrimerThreadStore`) | Keep. Threads stay in Primer |
| Suggestions (`SuggestionsExtension`: a suggestion Y.Doc, diff renderer, attribution) | Exported but experimental. Not in the docs yet. Open bugs (typing, deletes, comments on suggestions) | Adopt early, in chunk 3. Delete our own suggestions code |
| Forking and merging (example 08) | Example only | Not needed |

## Architecture

```
browser: BlockNote (@blocknote/core/y) + @y/websocket ──ws──▶ y/hub servers (N) ─▶ Redis streams ─▶ y/hub worker ─▶ Postgres (+ GCS blobs)
   │                                                           ▲ auth plugin ─▶ Primer /internal/live/permissions
   └─HTTP─▶ Primer API (N, stateless) ── REST (private) ───────┘   GET/PATCH ydoc, versions, rollback
              Postgres: documents, immutable versions, events, comments, auth, records
   browser ─HTTP (allowlisted history routes)─▶ y/hub
```

### Primer core keeps

- auth (sessions, PATs, OAuth, agent identities)
- documents and their metadata
- immutable versions and published exports
- the events log
- comments and threads
- collaborators and the ACL
- the MCP server
- indexing and search
- shared records
- widget code bundles
- digests

### y/hub owns live state

- Document address: `{org}/{documentId}`.
- y/hub owns sync, storage, edit history and attribution.
- Primer deletes its own Yjs storage, apply queue, compaction and in-process Hocuspocus.

### Versions

- BlockNote's version history runs on y/hub's history. It is the one version UI for live documents.
- **Sharing** a live document externally renders a frozen export and serves it through the immutable path. It is pinned, and created only on share, not on every save.
  - Search indexes live content directly, independent of sharing.
  - Nothing rebuilds CRDT state from an export.

### Agent edits

- An MCP call reaches a stateless Primer handler. The handler:
  - fetches the doc;
  - applies the BlockNote operation server-side;
  - sends the delta with `PATCH`, attributed `source:ai,agent:<id>,run:<runId>`.
- Concurrent human edits merge.
- Each handler caps decoded document size and concurrent transforms per pod.

### Undo an agent run

- Edits carry a server-assigned run id. Undo is a y/hub rollback filtered by that run.
- Ship run undo only once a test proves it keeps later human edits and the same agent's other runs. If it doesn't, ship without run undo. There is no stored-inverse fallback and no run-state table.

### Suggestions

- Chunk 3 adopts BlockNote's `SuggestionsExtension`.
- A suggestion doc is a y/hub branch. Accept and reject come from BlockNote.
- Until then, live documents have no suggestion mode.

### Comments

- Threads stay in Primer, through BlockNote's `ThreadStore`.
- Anchors are Yjs relative positions plus the quote. They survive deletion until the thread is resolved.

### Auth

- A small y/hub auth plugin (its own package in the Primer repo) calls Primer's internal permissions endpoint. One source of truth.
- On revocation, Primer calls `recheckAuth`.
- Browser sockets reuse the same-origin Primer session first. A Primer-minted short-lived token is added only if that fails.
- Browsers reach only the y/hub history routes BlockNote's version sidebar needs (allowlisted). Privileged routes (patch, rollback, delete) are private to Primer.

### Events, not tables

- Lifecycle events stay for notifications and replay.
- Decisions, mentions, reactions and tasks are deferred until a shipped feature uses them. When they come, they are events, with projections only for a demonstrated read.

### HTML live text

Stamping skips interactive elements and everything inside them:
- `a`, `button`, `label`, `select`, `option`, `summary`, `input`
- `[role=button]`
- elements with `on*` handlers

### Primer is stateless

- 2+ replicas with rolling updates.
- The expired-document purge runs under a Postgres advisory lock.
- SSE fan-out: each replica polls the durable event cursor with jitter, and streams resume.
- LISTEN/NOTIFY only if measurements need it.

### Adapter

- `apps/api/src/live/hub-client.ts` plus the auth-plugin package are the only code that knows y/hub's REST API.

## Migration and data

- Fresh start for live data. #162 never reached prod, so nothing exists to migrate.
- Existing prod documents stay immutable.

## Delivery: three PRs against master

1. **Stateless Primer + collaboration metadata.**
   - write provenance on c1's features (agent identities and proxy sign-in were replaced by `2026-12-09-identity-authorizations-design.md`)
   - threads across versions
   - collaborator and MCP tools
   - advisory-lock purge, cross-replica event wakes
   - first deploy uses Recreate (prod already does), then rolling updates with 2+ replicas
2. **Live documents.**
   - document type at creation
   - y/hub + Redis deployment (dry-dock and the self-host compose)
   - adapter and auth plugin
   - BlockNote on Yjs 14 (Markdown first) with version history
   - agent edits (and run undo, once proven), comments on live text, share-as-frozen-export
   - **Gate before prod**, on Daryl's staging environment:
     - **Load:** ≥200 concurrent editors across 100 docs plus 20 agents patching. No lost acknowledged edits. Flat memory over 1 h.
     - **Crash:** kill a y/hub pod, a worker, a Primer pod, and fail over Redis under load. Reconnect within 10 s, no lost acknowledged edits, no loop on 403.
     - **Restore:** restore from backup.
3. **Rich live documents.**
   - BlockNote suggestions (early adoption)
   - HTML live text (non-interactive only)
   - native blocks, widgets, records, tabs

## Risks we accept

- **Yjs 14 is a release candidate and y/hub is beta, with one maintainer.** Mitigations: pin exact versions, keep one adapter, run the backup and restore drills.
- **Redis is on the write path.** Use HA, persistence on, no eviction, and alerts on stream lag.
- **BlockNote suggestions are experimental.** We adopt them in the last chunk and can ship without them.

## Owner actions

- **Licence.** y/hub is AGPL, and its README asks commercial products to buy a licence. Get Polygon legal's view on running it unmodified as a separate service for Polygon and for open-source self-hosters, or budget the commercial licence.
- Ask Daryl for his PoC branch (the starting point for chunk 2).

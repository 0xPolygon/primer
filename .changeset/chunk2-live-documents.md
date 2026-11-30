---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-mcp": minor
---

Live documents. New Markdown documents are live by default (when the server runs
y/hub): several people edit them in the browser at once (BlockNote on Yjs 14),
with version history and restore, comments anchored to the live text (anyone
who can comment, including read-only viewers), and agent edits through new MCP
block tools (`primer_get_live_doc`, `primer_apply_ops`). A document's type
(live or immutable) is chosen at creation and never changes; existing documents
are immutable. Sharing a live document externally publishes a frozen copy.
Search indexes live text, including what people type.

Self-hosting: live documents need two new services, y/hub (`packages/yhub-auth`)
and Redis; see docs/self-host.md. Without them every document is immutable.

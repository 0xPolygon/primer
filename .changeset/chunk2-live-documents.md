---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-mcp": minor
---

Live documents. New Markdown documents made in the web UI or by hosted agents
are live by default (when the server runs y/hub); an API or stdio MCP create
that omits `mode` stays immutable, as before. Live documents: several people edit them in the browser at once (BlockNote on Yjs 14),
with version history and restore, comments anchored to the live text (anyone
who can comment, including read-only viewers), and agent edits through new MCP
block tools (`primer_get_live_doc`, `primer_apply_ops`). A document's type
(live or immutable) is chosen at creation and never changes; existing documents
are immutable. Sharing a live document externally publishes a frozen copy.
Search indexes live text, including what people type. Live edits made through
Primer record the person and how they acted (a session, or which key or grant,
and the agent named by `Primer-Agent`) in y/hub's history, as facts only.
Software reaches a live document's socket read-only, its presence included, and
revoking an OAuth grant closes the sockets its tokens opened.

Self-hosting: live documents are opt-in. They need two new services, y/hub
(`packages/yhub-auth`) and Redis, in `docker-compose.selfhost.live.yml`; see
docs/self-host.md. Without them every document is immutable, and an existing
`.env` and compose command keep working.

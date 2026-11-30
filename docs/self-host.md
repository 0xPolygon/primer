# Self-hosting Primer

## Live documents

Live documents are served by [y/hub](https://github.com/yjs/yhub), which runs next to the
Primer API as its own container (`packages/yhub-auth`), with Redis. y/hub keeps its tables in
a `yhub` database on Primer's Postgres.

Start it with the rest of the stack:

```sh
pnpm db:up
pnpm hub:up          # redis + yhub from docker-compose.yml
```

Set on the **Primer API**:

| Variable | Value |
| --- | --- |
| `YHUB_URL` | y/hub's private URL, e.g. `http://localhost:4400` |
| `PRIMER_INTERNAL_SECRET` | a long random string, the same on y/hub |
| `HUB_ORG` | optional, default `primer` |

Set on **y/hub**: `PRIMER_INTERNAL_URL` (the API's private URL), `PRIMER_INTERNAL_SECRET`,
`REDIS`, `POSTGRES` (see `packages/yhub-auth/README.md`).

Redis holds edits until y/hub's worker persists them: turn persistence on and use
`maxmemory-policy noeviction` (the compose file does both).

### The `/hub/` route

Browsers reach y/hub on Primer's own origin under `/hub/`, so the session cookie rides
along and y/hub's same-origin check passes. Route `/hub/*` to y/hub with the `/hub` prefix
stripped and the `Host` header kept, and forward **only**:

| Path (after `/hub`) | Methods |
| --- | --- |
| `/api/ws/v1/…` | GET (WebSocket upgrade) |
| `/api/ydoc/v1/…`, `/api/activity/v1/…`, `/api/changeset/v1/…` | GET |
| `/api/version/v1/…` | GET, POST, PUT, PATCH, DELETE |

Refuse everything else (patch, rollback, prune, delete, updated, recheckAuth), and strip
the `x-primer-internal` and `x-primer-actor` request headers. y/hub's permission objects
refuse those routes to browsers anyway; the proxy is the second layer. In development
Vite does this (`apps/web/vite.config.ts`). Never expose y/hub's port publicly.

The browser asks `GET /api/documents/:id/live` for `{ wsUrl, room, historyUrl }`. Behind a
TLS proxy set `AUTH_BASE_URL`, so the URLs use your public origin.

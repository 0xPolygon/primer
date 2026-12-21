# @polygonlabs/primer-api-types

The single public home of Primer's REST API wire contract: every request and
response DTO shape, the anchor shapes stored in `threads.anchor` and returned
by the threads endpoints, and the two runtime validators used to check
untrusted anchor payloads at the edges of the system (`isTextRangeAnchor`,
`isElementPathAnchor`).

Consumers: `apps/api` (route handlers, MCP tool bridge), `apps/mcp` (comment
formatting), and `apps/web` (transitively, via the parent-side companion
protocol module).

Its one runtime dependency is [Zod](https://zod.dev). Wire shapes defined as
Zod schemas live in `src/schemas/`, each exported with the type inferred from
it, so the API validates requests and clients parse responses against one
definition. `ApiErrorBody` is the `{ error, message? }` body of every API
error.

## Usage

```ts
import type { ThreadDTO, CreateThreadRequest } from '@polygonlabs/primer-api-types';
import { isTextRangeAnchor, isElementPathAnchor } from '@polygonlabs/primer-api-types';
import { ApiErrorBody } from '@polygonlabs/primer-api-types';

const parsed = ApiErrorBody.safeParse(await res.json());
```

## Development

This package is consumed as raw TypeScript source (`src/index.ts`) within the
Primer pnpm workspace — no build step is required for local development.
`publishConfig` points npm consumers at the compiled `dist/` output instead.

The MCP client validates responses with these schemas, so a field added to a response is optional until every server it talks to sends it. A field whose values can grow (a role, a visibility, a scope, an audience) is read as a plain string, so its value may be one the client does not list: compare against the exported lists before branching. An anchor of a kind the client does not list parses too, with its type and keys kept: narrow it with `knownAnchor` before reading shape fields.

```sh
pnpm --filter @polygonlabs/primer-api-types run typecheck
pnpm --filter @polygonlabs/primer-api-types run build
```

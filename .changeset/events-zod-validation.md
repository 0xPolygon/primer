---
"@polygonlabs/primer-api-types": patch
"@primer/api": patch
---

Validate document event requests with Zod schemas; a refused request gets the same status and message as before.

- `@polygonlabs/primer-api-types` adds `SendEventsRequest` and `EventInput` as Zod schemas, with their types now inferred from them, and schemas for the events list and stream query parameters (`EventIdCursor`, `EventNamespaceFilter`, `EventTypeFilter`, `EventsPageLimit`). The `EventInput` type now also admits `versionId: null`, which the server has always accepted as "no version". The event limits (`MAX_EVENTS_PER_BATCH`, `MAX_EVENT_PAYLOAD_BYTES` and the rest) keep their names and values.
- The events API checks the batch body and the `since`, `namespace`, `type` and `limit` parameters through those schemas.

---
"@polygonlabs/primer-api-types": minor
---

Response schemas accept a value they do not list yet for fields whose values can grow, so an installed client keeps reading responses when the server adds one. Those fields are now typed `string`; compare against the exported lists (`ViewerRole`, `CollaboratorRole`, ...) to branch.

- Opened fields: `ProvenanceDTO.kind`, `visibility` on documents and library entries, `DocumentDetailResponse.myRole`, `LibraryDocument.ownership`, `Collaborator.role`, `scopes` on `ApiTokenSummary` and `AuthorizationSummary`, `AuthorizationSummary.kind` and `EventRowDTO.audience`. `AdminStatsResponse.rangeDays` is now any `number`. The record payload types `PrimerEventPayloads['document-created'].visibility` and `PrimerEventPayloads['visibility-changed'].from` and `.to` are now `string` too.
- The lists and guards stay exported and closed: `ProvenanceKind`, `ViewerRole`, `CollaboratorRole` with `isCollaboratorRole`, `AuthorizationKind`, `EventAudience` with `isEventAudience`, and `API_TOKEN_SCOPES` with `isApiTokenScope`. Request schemas are unchanged and still refuse a value outside their list.
- TypeScript: code that assigned one of these fields to its union type no longer compiles. Narrow first, with a guard or a comparison.
- Anchors: `ThreadDTO.anchor` is now `ThreadAnchor`, which also reads an anchor of a kind this version does not list (`UnknownAnchor`), keeping its type and keys. Use `knownAnchor` to get a `TextRangeAnchor` or `ElementPathAnchor`, or null, before reading shape fields: comparing `anchor.type` no longer narrows. A malformed `text-range` or `element-path` anchor is still refused, and `AnchorData`, used for writes, is unchanged.

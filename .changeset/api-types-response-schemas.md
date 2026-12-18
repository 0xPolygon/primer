---
"@polygonlabs/primer-api-types": patch
---

Add Zod schemas for the API's response bodies, so clients can check what the server sends instead of trusting it.

- Every response DTO (`DocumentDetailResponse`, `ThreadsListResponse`, `EventsListResponse`, `LibraryResponse` and the rest) is now a Zod schema, with its type inferred from it under the same name. The anchor shapes (`TextRangeAnchor`, `ElementPathAnchor`, `AnchorData`) and `ProvenanceDTO` are schemas too.
- New schemas cover bodies that had no named type: `DocumentPatchResponse`, `DeleteDocumentResponse`, `CreateThreadResponse`, `CreateCommentResponse`, `CreateExternalShareResponse`, `AddExternalRecipientResponse`, `ShareSessionResponse`, `OkResponse`, and the OAuth bodies the MCP sign-in reads (`OAuthServerMetadata`, `OAuthTokenResponse`, `OAuthErrorBody`).
- `UploadErrorResponse.error` is now a `string`: the upload route also answers `invalid_body`, which the old type did not list.
- `Provenance` is now a type alias of `ProvenanceDTO` plus `principal`, with the same fields.

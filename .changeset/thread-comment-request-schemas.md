---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Creating a thread and writing a comment now validate the request body with a schema. A request with a single problem gets the same status and body as before. These answers change:

- A JSON `null` body now answers 400 (`invalid_anchor` when creating a thread, `invalid_body` for a comment) where it answered 500.
- The shape of `mentions` (an array of non-empty strings) is now checked with the rest of the body, before the server looks up the version, thread or comment. So a request with malformed `mentions` that would also be refused as not the latest version (409) or as not yours to edit (403) now gets 400 `invalid_mention`.
- A `mentions` array over the limit that also holds an item that is not a non-empty string now gets `invalid_mention` ("mention ids must be non-empty strings") rather than `too_many_mentions`. Likewise, an array holding both an unknown user id and an item that is not a non-empty string now gets "mention ids must be non-empty strings" rather than "unknown user id".

`CreateThreadRequest` and `CommentBodyRequest` are now Zod schemas with their types inferred from them; `mentions` stays typed `string[]`. `MAX_COMMENT_BODY_LENGTH` (5000) is exported.

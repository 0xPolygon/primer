---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Validate the bodies of document edits, version note edits and new versions with Zod schemas. Valid requests and refused requests get the same responses as before, except that a JSON `null` body to a document or version note edit now answers 400 with the usual message instead of a 500. `DocumentPatchRequest` and `VersionPatchRequest` are now Zod schemas with their types inferred, and `DocumentPatchRequest` includes `visibility`. The new `VersionNote` and `AddVersionForm` schemas describe a version note and the new-version form.

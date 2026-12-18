---
"@polygonlabs/primer-mcp": patch
---

Read the stored login file with a schema. A stored entry that is not a valid login now reads as signed out, instead of being used as is; every other entry in the file is kept exactly as stored when a login is saved, refreshed or cleared.

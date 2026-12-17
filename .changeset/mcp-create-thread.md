---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/plugin-primer": patch
---

The remote MCP endpoint has a new tool, `primer_create_thread`, that starts a
comment thread on the latest version of a document. The comment is anchored
on a quote that must appear exactly once in the page text; a quote that is
missing or repeated is refused. Scoped API tokens need `comments:write`.

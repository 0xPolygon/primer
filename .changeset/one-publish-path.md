---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-api-types": minor
"@polygonlabs/primer-mcp": minor
"@polygonlabs/plugin-primer": minor
---

Every publish goes through one path.

- **One publish path.** REST upload, REST add-version and the MCP publish
  tools share `publishDocument`, so MCP Markdown now carries the same theme
  marker as REST. Every version keeps its uploaded bytes verbatim. `.txt`
  uploads are accepted (`format: "text"` over MCP). Adding a version takes an
  optional `baseVersionNumber` (form field, and `primer_add_version` in both
  MCP servers); a stale base is refused with 409 `stale_base` and a fix, and
  two publishes on one base can't both win. Refusals carry
  `{ code, message, fix }` (api-types `Refusal`); REST keeps its `error` code
  alongside.
- **Page outbound policy.** The artifact CSP becomes `artifactCsp(policy)`;
  `standard` is unchanged, and `records` (for record-reading pages, later)
  allows no remote origin.

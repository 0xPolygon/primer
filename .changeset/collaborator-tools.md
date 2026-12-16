---
"@primer/api": minor
"@polygonlabs/primer-mcp": minor
"@polygonlabs/plugin-primer": minor
---

Share documents over MCP. Three new MCP tools, `primer_lookup_user`,
`primer_add_collaborator` and `primer_list_collaborators`, look a person up by
email and add them to a document, so they can read, comment or send events
without anyone sharing it by hand in the UI.

- **Same rules as REST.** REST and MCP call one implementation: owner only,
  the owner cannot be added, `commenter` is refused on org documents, unknown
  emails fail with `user_not_found` (no users are created), duplicates
  conflict, and the collaborator-added notification fires.
- **Scopes.** The tools need `collaborators:manage` (in the `share` bundle);
  `primer_lookup_user`, and adding by email, also need `users:read`. The tools
  only add: there is no way over MCP to change a role, remove anyone or change
  visibility.

Closes #98.

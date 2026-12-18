---
"@primer/api": patch
"@polygonlabs/primer-api-types": patch
---

Validate the bodies of collaborator adds and role changes with Zod schemas. Valid requests and refused requests get the same responses as before, except that a JSON `null` body to either now answers 400 with the usual message instead of a 500. `AddCollaboratorRequest`, `UpdateCollaboratorRequest` and `CollaboratorRole` are now Zod schemas with their types inferred; `COLLABORATOR_ROLES` and `isCollaboratorRole` are unchanged for callers.

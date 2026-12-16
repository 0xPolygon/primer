---
"@primer/api": minor
---

When the identity provider deactivates or unassigns a person, Primer now ends all their access at once over SCIM 2.0: their sessions, API keys, OAuth grants and open event streams. A deactivated person cannot sign in until the identity provider reactivates them, and then signs in afresh: nothing revoked comes back. Set `SCIM_TOKEN` and point the identity provider at `<origin>/scim/v2`; see `docs/operations/scim.md`.

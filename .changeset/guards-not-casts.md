---
"@primer/api": patch
"@primer/web": patch
"@polygonlabs/primer-api-types": patch
---

Replace non-null assertions and type casts with explicit checks. Valid API requests get the same responses as before. `bundleOf` now throws for a scope that belongs to no bundle instead of returning `undefined`; every scope the API defines belongs to a bundle.

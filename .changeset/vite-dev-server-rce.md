---
'@primer/web': patch
---

Security: raise the web app's `vite` floor to 8.3.7 (the lockfile now resolves 8.4.1), which fixes a critical advisory where a network-exposed dev server allowed remote code execution (GHSA-p4f5-76q4-ffq7). Only the dev server is affected; Primer's dev server listens on localhost and production serves the built bundle, so this clears the `pnpm audit` failure rather than closing a live exposure.

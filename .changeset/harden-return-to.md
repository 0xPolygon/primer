---
"@polygonlabs/primer-api-types": patch
"@primer/api": patch
---

`ReturnTo` now keeps a sign-in return path only when, read as a URL against this site, it stays on this site, and returns it in normalised form. A path containing a backslash or a control character, or one that normalises to a path beginning with two slashes, now becomes `/`. Same-origin paths with a query and fragment are kept as before. `AuthStateCookie` checks its `returnTo` the same way, so the sign-in callback also checks the stored path before redirecting to it.

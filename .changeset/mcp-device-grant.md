---
'@polygonlabs/primer-mcp': minor
---

Log in with the standard OAuth device grant (RFC 8628) and refresh tokens, falling back to the old `/api/device` flow on older servers. `primer_login` no longer returns the device code and `primer_login_status` takes no arguments. `primer_create_document` accepts `visibility` (`org` or `private`); documents are private by default.

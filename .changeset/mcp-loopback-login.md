---
'@polygonlabs/primer-mcp': minor
---

Sign in with the OAuth authorization code flow and PKCE over a loopback redirect: `primer_login` and `primer-mcp login` open the browser on Primer's consent page, and refresh tokens keep the session. `primer_login` now returns `authorizationUrl` instead of a device code, and `primer_login_status` takes no arguments. The device-code login and the fallback to `/api/device` are gone; on a machine without a browser, set `PRIMER_API_TOKEN` to a scoped key. `primer_create_document` accepts `visibility` (`org` or `private`); documents are private by default.

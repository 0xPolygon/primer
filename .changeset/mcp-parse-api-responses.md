---
"@polygonlabs/primer-mcp": patch
"@polygonlabs/primer-api-types": patch
---

The MCP server now checks every response it reads from the Primer server against the API's response schemas instead of trusting its shape.

- A successful response that does not match its schema is now an error: a `bad_request` error naming the operation and the first field that does not match, for example `Unexpected response to GET /api/me: displayName does not match`. A successful response that is not JSON is refused the same way. Before, such a body was passed on as it was. Adding a collaborator and revoking a key now check their bodies too, where before they ignored them.
- An API error body is read only when its `error` is a string, and its `message`, if any, is a string too. Any other JSON error body is ignored, and the error reports the HTTP status text, so a malformed body can no longer surface as `[object Object]`. OAuth refusals are read the same way.
- Sign-in metadata whose `issuer`, `authorization_endpoint` or `token_endpoint` is not a string is treated as a server without sign-in, with the same message as before.
- A token response, at sign-in or at refresh, must carry string `access_token` and `token_type` fields. A response without `token_type` is now refused. A refresh that does not return a new refresh token keeps the stored one, as before.
- `OAuthTokenResponse` in the API types now follows RFC 6749: `access_token` and `token_type` are required, and `expires_in`, `refresh_token` and `scope` are optional.

---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-api-types": minor
---

Service accounts are no longer for Claude only. Admins can now create a
service account for each AI tool, such as Claude or Glean, from the "Service
accounts" section on `/settings/tokens`. Each account has a name, and that
name labels everything the account does in Primer. Each account has its own
tokens, and the API attributes every action to the account that owns the
token.

The API replaces `/api/service-tokens` with `GET` and `POST
/api/service-accounts`, `POST /api/service-accounts/:accountId/tokens` and
`DELETE /api/service-accounts/:accountId/tokens/:tokenId`. All of them stay
admin-only and session-only. The existing Claude service account
(`service-claude`) and its tokens continue to work without change.

Mention lists, user search and email notifications now skip every service
account. Service accounts do not get email.

`@polygonlabs/primer-api-types` adds `ServiceAccountSummary`,
`ServiceAccountsListResponse`, `CreateServiceAccountRequest` and
`CreateServiceAccountResponse`.

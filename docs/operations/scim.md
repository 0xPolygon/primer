# SCIM deprovisioning

When the identity provider deactivates a person, or unassigns them from Primer, Primer ends all of their access at once:
their browser sessions, API keys, OAuth grants (and every token under them) and open event streams. Primer takes this
from the identity provider over SCIM 2.0. It is the only thing Primer uses SCIM for: people are still created and
updated when they sign in.

## How it works

- The identity provider sets a person's `active` to `false` (or sends `DELETE`). In one transaction Primer marks the
  person disabled, deletes their sessions, revokes their API keys and deletes their OAuth grants. Their open
  connections then recheck and close.
- A disabled person cannot sign in: the sign-in callback shows a page saying their access is turned off. No credential
  of theirs resolves, even one created in a race with the deactivation.
- `active` set back to `true` clears the mark. Nothing revoked comes back, and any credential issued in a race with the
  deactivation is cleared too: the person signs in again and creates new keys and connections.
- Deactivation and reactivation apply to every principal with the person's email, so a second row for the same person
  (a provisional row and a sign-in row, or a recreated account) never keeps access.
- Suspension in the identity provider is not a deprovisioning signal (Okta does not send it over SCIM).
- A SCIM user's `id` is the Primer user id. Its `userName` must be the person's email, the one they sign in with; it is
  matched case-insensitively.
- Create (`POST /Users`) links to the person with that email when they have signed in before. Otherwise Primer adds a
  provisional person (id `scim:…`) that their first sign-in with the same email adopts, so the identity provider can
  deactivate someone who was assigned but never signed in. The adopting sign-in's subject is recorded, so a later email
  change keeps the person, and an address reassigned to someone else never inherits them.
- `PUT` and `PATCH` change only `active`. Primer keeps the name and email it gets at sign-in.

Endpoints, under `<origin>/scim/v2`:

| Request | Use |
|---|---|
| `GET /ServiceProviderConfig` | capabilities |
| `GET /Users?filter=userName eq "<email>"` | find a person before create |
| `GET /Users?startIndex=1&count=100` | import, a page at a time (up to 100) |
| `GET /Users/<id>` | read one person |
| `POST /Users` | link or create a person |
| `PATCH /Users/<id>` | set `active` |
| `PUT /Users/<id>` | full replace; only `active` is honoured |
| `DELETE /Users/<id>` | same as `active=false` |

## Configure Primer

Set `SCIM_TOKEN` to a long random secret (`openssl rand -hex 32`) in the deployment's secrets. Requests must send it as
`Authorization: Bearer <token>`; it is compared in constant time. Without `SCIM_TOKEN`, every `/scim` path answers 404.
To rotate it, change the value in both Primer and the identity provider.

## Configure the identity provider (Okta)

In the Primer app integration (the same one people sign in with):

1. General: enable SCIM provisioning.
2. Provisioning → Integration:
   - SCIM connector base URL: `<origin>/scim/v2`
   - Unique identifier field for users: `userName` (the person's email)
   - Supported provisioning actions: Push New Users (and Import New Users and Profile Updates if wanted)
   - Authentication mode: HTTP Header, Authorization: Bearer `<SCIM_TOKEN>`
   - Test the connector configuration, then save.
3. Provisioning → To App: enable **Create Users** (so assignment links people) and **Deactivate Users**. Leave Update
   User Attributes and Sync Password off: Primer ignores them.

Any other SCIM 2.0 identity provider works the same way: base URL, bearer token, and `active=false` on deprovisioning.

## Test procedure

Before relying on it, with a test user in the identity provider:

1. Assign the test user to Primer. Sign in as them in a browser, create an API key, connect an MCP client (OAuth), and
   open a document so its event stream is live.
2. Deactivate the test user in the identity provider. Check within a minute that the browser is signed out, the API key
   and the MCP client get 401, and the open document stops receiving live updates. Signing in shows the "access turned
   off" page.
3. Reactivate the user. Check that sign-in works again and that the old key and MCP client still get 401.
4. Repeat steps 1 and 2 with unassigning the user from the Primer app instead of deactivating them.

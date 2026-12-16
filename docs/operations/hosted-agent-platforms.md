# Hosted agent platforms

A hosted agent platform runs one instance per person on a server, each at its own host under one domain (`alice.agents.example.com`). A loopback callback can't reach such an instance: the redirect lands on the person's own machine. A deployment can therefore name one platform whose instances sign in with their own `https` callback, under the platform's name, on the single consent page.

## Configuration

Set all three, or none (none is the default: the feature is off). Setting only some stops the API from starting.

| Variable | Example | Meaning |
| --- | --- | --- |
| `OAUTH_PLATFORM_DOMAIN` | `agents.example.com` | The reserved domain. Every host exactly one label under it is treated as one of the platform's instances. |
| `OAUTH_PLATFORM_NAME` | `Example Agents` | The name the consent page shows for its instances. |
| `OAUTH_PLATFORM_CALLBACK_PATH` | `/primer/callback` | The one callback path every instance uses: `/`-separated segments of letters, digits, `_` and `-`. |

Every host exactly one label under the domain must be operated by the platform operator, because the rule treats each of them as an instance: it is shown under the platform's name and can receive authorization codes. The operator's own hosts there (a sign-in relay, a status page) are trusted like instances. A host there that is delegated to a third party, or a DNS record left dangling, could receive an authorization code. Anything not run by the operator, such as apps an agent builds, lives outside that level.

## What is accepted

A callback is accepted, at registration and at `/oauth/authorize`, only when it is exactly `https://<label>.<domain><callback path>`:

- `<label>` is one DNS label (letters, digits and `-`, not starting or ending with `-`); the host is compared without case.
- Refused: the bare domain, two labels deep, any other path (a trailing `/` included), `http`, any port (an explicit `:443` too), a query, a fragment or userinfo.

`/oauth/authorize` matches the registered callback exactly, as for every other https client, and checks it against the configuration in force, both when the page opens and when the person approves: after the domain or path changes, or the variables are removed, callbacks registered under the old setting get no new codes.

## What a configuration change leaves alive

"No new codes" is all a change does. Grants and refresh tokens already issued under an earlier domain or path keep working after the configuration changes or is removed: a refresh does not look at the callback. A refresh token unused for 30 days ends by itself, but an instance that keeps refreshing never stops. There are two ways to end them on purpose:

- Each person revokes the grant in Settings.
- An operator deletes the affected client rows from `oauth_clients` in the database (those whose `redirect_uris` hold the old callbacks). Deleting a client deletes its grants, codes and tokens with it.

## How an instance signs in

1. The instance registers itself once at `POST /oauth/register` with its own callback as the only `redirect_uris` entry, for example `{"client_name": "Alice's agents", "redirect_uris": ["https://alice.agents.example.com/primer/callback"]}`, and keeps the returned `client_id`.
2. It sends the person to `/oauth/authorize` with that callback, PKCE (S256) and a `state`, like any OAuth client.
3. The person sees one page: the platform's configured name (never the registered `client_name`), the instance's host, and the permissions. Allow sends the code to the instance's callback. Settings lists the grant with the instance's host, not the registered `client_name`, and still does after the configuration changes or is removed.

A client that registers any other callback beside its instance callback (a second instance, a loopback one) is not a known client: it gets the two-step consent for unverified clients and is shown under its own name, marked unverified.

The claude.ai connector and loopback callbacks work exactly as before.

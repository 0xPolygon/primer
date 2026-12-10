# Hosted agent platforms

A hosted agent platform runs one instance per person on a server, each at its own host under one domain (`alice.agents.example.com`). A loopback callback can't reach such an instance: the redirect lands on the person's own machine. A deployment can therefore name one platform whose instances sign in with their own `https` callback, under the platform's name, on the single consent page.

## Configuration

Set all three, or none (none is the default: the feature is off). Setting only some stops the API from starting.

| Variable | Example | Meaning |
| --- | --- | --- |
| `OAUTH_PLATFORM_DOMAIN` | `agents.example.com` | The reserved domain. Every host exactly one label under it is one of the platform's instances. |
| `OAUTH_PLATFORM_NAME` | `Example Agents` | The name the consent page shows for its instances. |
| `OAUTH_PLATFORM_CALLBACK_PATH` | `/primer/callback` | The one callback path every instance uses: `/`-separated segments of letters, digits, `_` and `-`. |

Reserve the domain for the platform's instances. Anything one label under it is shown under the platform's name, so nothing else (such as apps an agent builds) may live there.

## What is accepted

A callback is accepted, at registration and at `/oauth/authorize`, only when it is exactly `https://<label>.<domain><callback path>`:

- `<label>` is one DNS label (letters, digits and `-`, not starting or ending with `-`); the host is compared without case.
- Refused: the bare domain, two labels deep, any other path (a trailing `/` included), `http`, any port (an explicit `:443` too), a query, a fragment or userinfo.

`/oauth/authorize` matches the registered callback exactly, as for every other https client, and checks it against the configuration in force: after the domain or path changes, or the variables are removed, callbacks registered under the old setting get no new codes.

## How an instance signs in

1. The instance registers itself once at `POST /oauth/register` with its own callback as the only `redirect_uris` entry, for example `{"client_name": "Alice's agents", "redirect_uris": ["https://alice.agents.example.com/primer/callback"]}`, and keeps the returned `client_id`.
2. It sends the person to `/oauth/authorize` with that callback, PKCE (S256) and a `state`, like any OAuth client.
3. The person sees one page: the platform's configured name (never the registered `client_name`), the instance's host, and the permissions. Allow sends the code to the instance's callback.

A client that registers any other callback beside its instance callback (a second instance, a loopback one) is not a known client: it gets the two-step consent for unverified clients and is shown under its own name, marked unverified.

The claude.ai connector and loopback callbacks work exactly as before.

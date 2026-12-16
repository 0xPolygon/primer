---
"@primer/api": minor
---

A deployment can name one hosted agent platform with `OAUTH_PLATFORM_DOMAIN`, `OAUTH_PLATFORM_NAME` and `OAUTH_PLATFORM_CALLBACK_PATH` (all unset: off, as before). Its instances register their own `https` callback, exactly the callback path on a host one label under the domain, and a client whose only callback is one of these gets the single consent page under the configured name and the instance's host. Settings lists a hosted instance's grant by its host, so two instances' grants can be told apart. The claude.ai connector, loopback callbacks and the two-step consent for unverified clients are unchanged.

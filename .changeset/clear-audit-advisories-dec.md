---
'@primer/api': patch
'@primer/web': patch
'@polygonlabs/primer-mcp': patch
---

Security: clear the `pnpm audit` advisories in three dependencies. The web app now uses `react-router-dom` 7.18.7, which fixes six React Router advisories, for example a ReDoS in `matchPath` and an open redirect in `redirect()`. A new override sets `cross-spawn` 7 to 7.1.1 or later, which fixes three command-injection advisories on Windows. Primer does not use the code path that spawns processes. A new override sets `semver` 7 to 7.8.6 or later, which fixes a ReDoS in range parsing.

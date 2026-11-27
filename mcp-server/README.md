# yearly-mcp — the MCP connector

The internet-facing service that lets Claude read your Yearly planner. Setup,
deployment and verification are in [../SELF_HOSTING.md](../SELF_HOSTING.md). This
file covers how the code is laid out.

It is a separate package from the app on purpose. This dependency tree is the
one exposed to the public internet: it serves on `node:http`, opens the app's
SQLite file read-only, and contains none of the app's routes or secrets.
Comments marked `§n` refer to sections of the `mcp-connector` skill in
[vkotaru/claude-skills](https://github.com/vkotaru/claude-skills), which this
follows.

| File | What it does |
|---|---|
| `src/config.ts` | Every setting and guard, checked at import. Refuses to start with a readable list. |
| `src/queries.ts` | **The chokepoint.** The only SQL against the app's database, and the app's visibility rule (own + shared, never others' private, never deleted). |
| `src/tools.ts` | The four tools as plain functions over `queries.ts`. No SQL here (`npm run chokepoint`). |
| `src/oauth.ts` | OAuth 2.1: DCR, consent (Sign in with Google), token, revoke, discovery. |
| `src/tokens.ts` | Access/refresh tokens. Per-call revocation and allowlist re-check. |
| `src/google.ts` | Google ID-token verification, nonce-bound to the consent page. |
| `src/server.ts`, `src/http.ts` | Exact-path router, host/origin/protocol checks, the public/private socket split. |
| `src/store.ts` | The connector's own SQLite file: clients, codes, tokens, audit log. |

```bash
npm ci
npm test          # 31 tests: visibility, dates, the full OAuth dance, protocol refusals
npm run check     # chokepoint + dependency isolation + typecheck
```

The tests build the app's real schema by running `server/src/db.ts`, so they
need `server/node_modules` installed.

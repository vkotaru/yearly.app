# AGENTS.md

Technical guide to this repo, for coding agents and human contributors alike. For what the app
is and a quick start, see [README.md](README.md).

## What this is

Year-at-a-glance planner: a 12-month × 31-day grid of multi-day entries (trips, events, work
blocks), plus week-year, month and list views. React 18 + Vite 6 client, Express + better-sqlite3
server, types shared through `shared/types.ts`. Offline-first PWA (Dexie + a pending-sync queue).

## Commands

Three separate `package.json`s (root, `client/`, `server/`), each with its own `node_modules`.
There is no npm-workspaces setup; install in each.

```bash
./dev.sh                # install deps, write template .env files if missing, npm run dev
./run-dev.sh            # install deps, re-seed (--clear), then npm run dev
npm run dev             # server (tsx watch, :3001) + client (vite, :5173, proxies /api → :3001)
npm run seed            # seed sample entries for the first user, current year (idempotent by category)
npm run seed -- --clear | --keep | --year=2027 | --user=foo@bar.com
npm run build           # client: tsc -b && vite build; server build is a no-op
npm start               # NODE_ENV=production tsx — server also serves client/dist
```

`./run-dev.sh` passes `--clear`, which **deletes all entries for the current year** before
seeding. Use `./dev.sh` on a database you care about.

No linter, no CI, and no tests for the app itself. Before committing, verify with
`cd client && npm run build` (this is the client typecheck) and `cd server && npx tsc --noEmit`
for the server. The MCP connector does have tests: `cd mcp-server && npm test && npm run check`
(they build the app's real schema from `server/src/db.ts`, so `server/node_modules` must be
installed).

## Environment

- `server/.env` (template: `server/.env.example`): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `JWT_SECRET`, `ALLOWED_EMAILS`, `DATABASE_PATH` (default `server/data/yearly.db`), `PORT`,
  `FRONTEND_URL` (CORS).
- `client/.env`: `VITE_GOOGLE_CLIENT_ID` (must match the server's).
- `ALLOWED_EMAILS` is a comma-separated list of emails and/or `@domain`s. **Unset = everyone is
  rejected (fail closed).** It is re-checked on every request in `middleware/auth.ts`, not just at
  login. If `JWT_SECRET` is unset, a random one is generated per boot, logging everyone out.
- Local dev skips Google entirely: `POST /api/auth/dev-login` (only registered when
  `NODE_ENV !== 'production'`) upserts a `dev-user` that is exempt from the allowlist.

## Architecture

### Server (`server/src/`)

- `db.ts` creates tables and runs **ad-hoc, idempotent migrations** at import time: check
  `PRAGMA table_info`, then `ALTER TABLE ADD COLUMN`. There is no migration framework — add new
  columns the same way, at the end of the file, never by editing the `CREATE TABLE`.
- Routes: `auth`, `entries` (REST CRUD + nested comments/todos), `settings`, `backup` (JSON
  export/restore), `sync` (`GET /changes?since=`, `POST /push`). All but auth use `requireAuth`
  (JWT in an httpOnly `auth_token` cookie).
- Deletes are soft (`deleted_at`); deleting an entry also soft-deletes its comments and todos.
- Visibility: an entry is visible to a user if `is_private = 0` or they own it. Non-private entries
  are shared across all allowed users — keep that filter on any new query.
- The server is run by `tsx` in production too; there is no compiled output. Imports use `.js`
  extensions (Node16 ESM) and reach shared types via `../../../shared/types.js`.

### Client (`client/src/`)

- Provider stack: `AuthProvider` → `SettingsProvider` → `HistoryProvider` → `EntriesProvider` →
  `ViewContainer`, which switches between `views/YearGridView`, `WeekYearView`, `MonthView` and
  `ListView`. `components/YearGrid/` appears to be the pre-views grid and is not imported anywhere.
- `contexts/EntriesContext.tsx` is the only place entries are read or written. It maps Dexie rows
  to `Entry` with `id = serverId ?? -localId`, so **a negative `id` means not yet synced**.
- `contexts/HistoryContext.tsx` provides undo/redo (Ctrl+Z via `hooks/useUndoRedoKeyboard.ts`);
  entry mutations from the UI should go through it so they're undoable.
- `utils/entryPosition.ts` / `entryLayout.ts` place entries on the grid. Entries can span months
  (`month` … `end_month`); `row_index` is the vertical slot within a month row, and moves/resizes
  check conflicts across the whole span.

### Offline / sync (`client/src/lib/db.ts`, `lib/sync.ts`)

- `lib/db.ts` is the Dexie schema. Its header comment holds the versioning rules: **versions are
  append-only** — add `version(N+1)` with an `.upgrade()`, never edit an existing block. Only
  indexed fields go in `.stores()`; a new non-indexed field needs no new version.
- The SW update prompt (`components/SWUpdatePrompt`, `registerType: 'prompt'` in
  `vite.config.ts`) is what makes new Dexie migrations run on the first load after a deploy.
  Don't remove it or switch to auto-update.
- Entry writes go to Dexie first; if online they then call the REST API directly, and fall back to
  queueing in `pendingSync` on failure or when offline. `flushPendingSync` pushes the queue to
  `/api/sync/push` (server-wins via `updated_at`) and maps local IDs to server IDs.
- Entry loads read Dexie, then do a full `fetchEntries(year)` reconcile, then `pullChanges()`.
- Comments, todos and settings still call the REST API directly from components — they are not
  offline-capable yet, even though Dexie has tables for them.
- Known gotcha: the server writes `updated_at` with SQLite `datetime('now')`
  (`YYYY-MM-DD HH:MM:SS`), while the client's `since` cursor is an ISO string from its own clock.
  String comparison makes `/changes` miss same-day updates; the full per-year reconcile currently
  masks this.

### Adding a field to entries

Touch all of: `server/src/db.ts` (migration), `shared/types.ts` (`Entry` + both DTOs), the
create/update handlers in `routes/entries.ts` **and** `routes/sync.ts`, `routes/backup.ts`,
`client/src/lib/db.ts` (`DexieEntry`), and `dexieToEntry`/`entryToDexie` in `EntriesContext.tsx`.

## Deployment

Self-hosted in Docker behind Tailscale: [SELF_HOSTING.md](SELF_HOSTING.md). `./deploy.sh` runs
the app (tailnet-only, its own sidecar, listening on a unix socket via `PORT=unix:/path`);
`./deploy.sh --internal` adds the MCP connector for an MCP gateway (on the `homelab`
Docker network), and `./deploy.sh --mcp` its own public Funnel endpoint. They combine.
`scripts/deploy-gate.sh` is the forced command for a deploy-only SSH key (`ssh yearly-deploy
deploy|status|logs|health`); it takes deploy.sh's flags from `DEPLOY_FLAGS` in `.env`.

- `Dockerfile` has two targets, `app` and `mcp`. Always build with an explicit `--target`: the
  last stage is the connector, so a bare `docker build .` produces the wrong image.
- `tailscale/serve.json` (the app) must never contain `AllowFunnel`; `deploy.sh` refuses to
  deploy if it does.
- In `docker-compose.yml`, every variable on the profiled `mcp` services uses `${VAR:-}`, never
  `${VAR:?}`: Compose interpolates the whole file, so a required variable there would break
  `docker compose up` for the app. The connector validates its own settings at startup.

The Railway config (`nixpacks.toml`, `railway.json`) still works for the old deployment: mount a
volume at `/data` and set `DATABASE_PATH=/data/yearly.db`.

### MCP connector (`mcp-server/`)

A separate package with its own dependency tree and Docker stage. It is how Claude reads the
planner, read-only, through one or both of two surfaces:

- **internal** (`MCP_INTERNAL_LISTEN`): `/mcp` and `/healthz` only, **service tokens only**
  (`src/service-tokens.ts`, `scripts/mcp-service-tokens.mjs`). An MCP gateway on the same host reaches it
  at `http://yearly-mcp:8790/mcp` through `mcp-internal-proxy`. The recommended path.
- **public** (`MCP_PUBLIC_ORIGIN`): OAuth 2.1 with Sign in with Google, on its own Funnel'd
  Tailscale node. Optional: leave `MCP_PUBLIC_ORIGIN` empty and no OAuth code path is reachable.

`src/server.ts` picks the credential from the listener a request arrived on: the internal one
verifies service tokens and nothing else, every other one OAuth JWTs only. Keep that split; the
tests in `tests/service-tokens.test.ts` hold it. Rules that keep it safe:

- It opens the app's SQLite file **read-only**, and compose mounts that volume `:ro`. It never
  writes app data; its own OAuth state is in a separate file (`src/store.ts`).
- Every read of app data goes through `src/queries.ts`, which applies the same visibility rule as
  `routes/entries.ts` (shared or owned, not deleted). `src/tools.ts` must contain no SQL;
  `npm run chokepoint` enforces it.
- **A new entry column is not exposed until it is added to `ENTRY_COLUMNS` in `queries.ts`.**
  That is deliberate. When adding a field to entries, decide whether Claude should see it.
- It must never receive `JWT_SECRET`; `src/config.ts` refuses to start if it does.

## Other docs in the repo

`CONTEXT.md`, `PROJECT_ANALYSIS.md` and `IMPROVEMENTS.md` date from 2026-03 and predate the
offline/sync work (e.g. they say there is no offline support). Use them for history, verify
against the code. `docs/GOOGLE_CALENDAR_SYNC.md` is a design proposal, not implemented.

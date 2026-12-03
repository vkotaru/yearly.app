# Self-hosting Yearly behind Tailscale

Yearly runs in Docker on your own machine, reachable only from your tailnet. An
optional second piece, the **MCP connector**, lets Claude read your planner. It
has two ways in, and you can enable either or both:

- **Internal, through an MCP gateway (recommended).** The gateway is the
  one public MCP endpoint for all your self-hosted apps: Claude signs in to it
  once, and it calls each app over the server's `homelab` Docker network.
  The gateway reaches Yearly at `http://yearly-mcp:8790/mcp` with a
  service token scoped `entries:read`. Yearly itself then has nothing on the
  public internet. `./deploy.sh --internal`.
- **Its own public connector (optional).** Yearly's own Funnel'd endpoint, with
  OAuth and Sign in with Google, for connecting Claude to Yearly directly.
  `./deploy.sh --mcp`.

Files: `Dockerfile`, `docker-compose.yml`, `deploy.sh`, `.env.example`,
`tailscale/serve.json`, `tailscale/serve-mcp.json`, `mcp-server/`.

## What runs

```
you (on tailnet) ──► yearly.<tailnet>.ts.net:443          [tailnet only]
                       tailscale sidecar ──unix socket──► app  (Express + SPA, SQLite)
                                                           │ yearly-data volume (read-write)
                                                           ▼
MCP gateway ───────► http://yearly-mcp:8790/mcp            [homelab Docker network]
   (--internal)          mcp-internal-proxy ──unix socket──► mcp
                         /mcp and /healthz only, service tokens only

Claude's cloud  ──► yearly-mcp.<tailnet>.ts.net:443       [PUBLIC — Funnel, --mcp only]
                       /mcp  /register  /token  /revoke  /.well-known/*
you (on tailnet) ──► yearly-mcp.<tailnet>.ts.net:8443     [tailnet only, once hardened]
                       /authorize (sign in with Google to approve)
                       tailscale-mcp sidecar ──unix socket──► mcp
                                                           │ yearly-data mounted READ-ONLY
```

- **No host ports.** Both services listen on unix sockets, each mounted by
  exactly one proxy, so `ss -tlnp` on the box shows nothing new.
- **The app is never funnelled.** `deploy.sh` refuses to run if
  `tailscale/serve.json` contains `AllowFunnel`.
- **The connector can't reach the app.** It sits on its own Docker network
  (`mcpnet`, shared with nothing) and has no route to the app's, or to
  `homelab`. Only the internal proxy is on `homelab`, and it mounts only the
  internal socket, so nothing there can reach OAuth or the consent screen. The
  one thing the connector and the app share is the
  data volume, which the connector mounts **read-only**: SQLite has no
  database users, so that mount is the least-privilege control. A fully
  compromised connector can't write one row of yearly data, because the kernel
  refuses the write.
- **The connector has its own dependency tree** (`mcp-server/package.json`):
  no Express app, none of the app's routes, no `JWT_SECRET`. It can't mint an
  app session, and it refuses to start if it is handed one.
- **Access is read-only.** There are four tools: `list_entries`, `get_entry`,
  `year_overview` and `find_free_days`.

## 1. One-time setup

With `--internal` only, skip the Google and Tailscale steps below except the
app's own key: nothing of the connector's is on the tailnet or the internet.
You need `MCP_ALLOWED_EMAILS` in `.env`, and the `homelab` network, which
the gateway's setup creates (`docker network create homelab` if it doesn't exist).

### Google Cloud console (`--mcp` only for the connector origins)

Open your existing OAuth client (*APIs & Services → Credentials*) and add the
new origins to **Authorized JavaScript origins**:

- `https://yearly.<tailnet>.ts.net`, for the app
- `https://yearly-mcp.<tailnet>.ts.net`, for the consent screen during bring-up
- `https://yearly-mcp.<tailnet>.ts.net:8443`, for the consent screen once
  hardened (step 5)

### Tailscale admin console

1. **App key.** *Settings → Keys → Generate auth key* (reusable). This becomes
   `TS_AUTHKEY`.
2. **Connector key, tagged (`--mcp` only).** A second reusable key with tag **`tag:mcp`**. This
   becomes `TS_MCP_AUTHKEY`. If the tag already exists for another app's
   connector, reuse it: the ACL below applies to every node with it.
3. **ACL.** `tag:mcp` gets Funnel, and appears in no `src`, so the
   internet-facing node can be reached but can reach nothing on the tailnet:

   ```jsonc
   "tagOwners": { "tag:mcp": ["autogroup:admin"] },
   "nodeAttrs": [ { "target": ["tag:mcp"], "attr": ["funnel"] } ],
   "acls": [
     // By identity, not device: tagged nodes are not members and get nothing.
     { "action": "accept", "src": ["autogroup:member"], "dst": ["*:*"] },
   ],
   ```

### On the server

```bash
git clone <repo> yearly.app && cd yearly.app
cp .env.example .env
$EDITOR .env     # every value is explained in the file
```

## 2. Deploy

```bash
./deploy.sh                    # the app
./deploy.sh --internal         # + the connector, for an MCP gateway (recommended)
./deploy.sh --internal --mcp   # + the connector's own public endpoint too
```

`deploy.sh` builds the checked-out commit, starts it, and waits until the
containers report that commit: over the app's socket; with `--internal`, from a
throwaway container on `homelab`, which also checks that no OAuth endpoint
answers there; and with `--mcp`, through the real Funnel. To update:
`git pull && ./deploy.sh --internal` (with the same flags as before), or
`ssh yearly-deploy deploy` from your own machine (below).

Without `--mcp` the connector runs with no public side at all, even if `.env`
still names `MCP_PUBLIC_ORIGIN`: no OAuth, no consent page, no Google settings
needed.

The first time, confirm each sidecar authenticated:
`docker compose logs tailscale tailscale-mcp`.

### Deploying from another machine

`scripts/deploy-gate.sh` lets a dev machine deploy over SSH with a key that can
do nothing else. sshd runs the script as a forced command, and it accepts only
`deploy [branch|vX.Y.Z]`, `status`, `logs [service] [lines]` and `health`: no
shell, no pty, no forwarding (`restrict`). `deploy` fetches, fast-forwards the
checkout (it refuses if the server's checkout has local changes or has
diverged), then runs `./deploy.sh` with the flags in `DEPLOY_FLAGS` in `.env`.

On the dev machine, make a key just for this:

```bash
ssh-keygen -t ed25519 -N '' -C yearly-deploy -f ~/.ssh/yearly_deploy
```

and add to `~/.ssh/config`:

```
Host yearly-deploy
  HostName <server address>
  User <server user>
  IdentityFile ~/.ssh/yearly_deploy
  IdentitiesOnly yes
  BatchMode yes
```

Once, on the server, from the checkout (the script must already be in it):

```bash
echo "command=\"$PWD/scripts/deploy-gate.sh\",restrict $(cat yearly_deploy.pub)" >> ~/.ssh/authorized_keys
```

Then:

```bash
ssh yearly-deploy deploy          # update the checked-out branch and deploy it
ssh yearly-deploy deploy main     # switch to main first
ssh yearly-deploy status
ssh yearly-deploy logs app 200
ssh yearly-deploy health
```

## 3. Move your data off Railway

**Recommended: copy the whole database file.** It keeps every user, every
deleted-entry marker and every ID. Take `yearly.db` out of the Railway volume
(path `$DATABASE_PATH`, usually `/data/yearly.db`), for example with
`railway ssh`. Then, on the server:

```bash
docker compose stop app
docker compose run --rm -T --no-deps app \
  sh -c 'rm -f /data/yearly.db-wal /data/yearly.db-shm && cat > /data/yearly.db' < yearly.db
docker compose start app
```

`run` uses the app image's non-root user, so the file ends up owned by the user
the app runs as.

**Fallback: per-user JSON.** Each person signs in on the old instance, exports
*JSON backup* from the user menu, signs in on the new one and restores it.
Two caveats with the current restore route: entries you deleted come back
(export includes soft-deleted rows and restore doesn't keep `deleted_at`), and
legacy entries with no owner are skipped.

Each phone or browser keeps its own offline copy (IndexedDB) keyed to the old
hostname. Open the new URL and sign in. If you installed the old PWA, install
the new one too, since Android ties an installed PWA to its host.

## 4. Connect Claude

### Through an MCP gateway (`--internal`)

Mint the gateway's token inside the connector. `--user` is the Yearly account it
reads as: it must have signed in to the app once and be on `MCP_ALLOWED_EMAILS`.

```bash
docker compose exec mcp node scripts/mcp-service-tokens.mjs mint \
    --name mcp-gateway --user you@example.com --scopes entries:read
```

The token (`yrsvc_…`) is printed once; only its hash is kept. Put it in the
gateway's secrets with the URL `http://yearly-mcp:8790/mcp` (see your gateway's setup). Then:

```bash
docker compose exec mcp node scripts/mcp-service-tokens.mjs list
docker compose exec mcp node scripts/mcp-service-tokens.mjs rotate mcp-gateway
docker compose exec mcp node scripts/mcp-service-tokens.mjs revoke mcp-gateway
```

Every call re-checks the token row, the account and `MCP_ALLOWED_EMAILS`, so a
revoke or an allowlist change applies on the next call. Service tokens work
only on the internal listener, and OAuth tokens never do.

### Directly, with Yearly's own connector (`--mcp`)

In Claude: *Settings → Connectors → Add custom connector*, URL
**`https://yearly-mcp.<tailnet>.ts.net/mcp`** (exactly that, including `/mcp`).
Claude opens the consent screen in your browser: check what it asks for, then
**Continue with Google** using an address on `MCP_ALLOWED_EMAILS`. That account
must have signed in to Yearly at least once.

Grants last until they go 30 days unused or are revoked:

```bash
docker compose exec mcp node scripts/mcp-tokens.mjs list
docker compose exec mcp node scripts/mcp-tokens.mjs revoke <jti>
docker compose exec mcp node scripts/mcp-tokens.mjs revoke-all
```

Removing an address from `MCP_ALLOWED_EMAILS` (then `./deploy.sh --mcp`) cuts
it off at its next call, without revoking anything.

## 5. Harden: move the consent screen onto the tailnet

Once the connection works end to end, set this in `.env` and redeploy:

```bash
MCP_AUTHORIZE_ORIGIN=https://yearly-mcp.<tailnet>.ts.net:8443
```

Discovery now sends the browser to `:8443`, which is Serve only and not
Funnel. So a grant can only be approved from a device on your tailnet, even by
someone who holds an allowlisted Google account. Claude's cloud never loads
`/authorize`; it only redirects your browser there. `deploy.sh` then checks
that the public origin answers 404 for `/authorize`. Reconnect Claude once to
confirm the flow still works. If it fails, unset the variable to go back.

## 6. Verify (do all of it)

With `--internal`, `deploy.sh` already checked the listener from `homelab`.
Also confirm the connector has no route there:

```bash
docker compose exec mcp getent hosts yearly-mcp   # must FAIL
```

With `--mcp`, from a device with Tailscale **off**, such as a phone on cellular:

```
https://yearly-mcp.<tailnet>.ts.net/healthz    → must answer (JSON with the commit)
https://yearly.<tailnet>.ts.net                → must NOT connect
```

If the app answers, stop and fix the ACL. Every other control assumes it
doesn't.

On the server:

```bash
docker compose --profile mcp exec mcp getent hosts app   # must FAIL (no route)
docker compose --profile mcp exec mcp node -e \
  "new (require('better-sqlite3'))('/app-data/yearly.db').exec('DELETE FROM entries')"   # must fail: readonly
sudo ss -tlnp | grep -E '0\.0\.0\.0|\[::\]'               # nothing new from yearly
```

## Backups

The database is one SQLite file on the `yearly-data` volume. A consistent
snapshot, taken while the app runs, saved outside the checkout:

```bash
mkdir -p ~/.yearly/backups
docker compose exec -T app node --input-type=module -e \
  "import D from 'better-sqlite3'; await new D(process.env.DATABASE_PATH, { readonly: true }).backup('/tmp/snap.db')"
docker compose exec -T app cat /tmp/snap.db > ~/.yearly/backups/yearly-$(date +%F-%H%M).db
docker compose exec -T app rm /tmp/snap.db
```

That copy is on the same disk. Getting one off the box (restic, Borg, a cloud
bucket) is still worth doing.

## Troubleshooting

- **Google button says the origin is not allowed:** the origin, port included,
  is missing from the OAuth client (step 1).
- **Claude reports a generic connection error:** `docker compose logs mcp`.
  Host and resource mismatches are logged with what was received and what was
  expected (`mcp_host_rejected`, `mcp_resource_mismatch`).
- **"Open Yearly and sign in with this Google account once":** the connector
  reads accounts and can't create them. Sign in to the app first.
- **The connector exits at start:** it prints every missing or unsafe setting.
  Fix `.env` and redeploy.
- **The gateway gets 421 from Yearly:** it must dial `yearly-mcp:8790` by that
  name (the `Host` the internal listener checks). Another name needs
  `MCP_INTERNAL_ALLOWED_HOSTS`.
- **The gateway gets 401:** `mcp-service-tokens.mjs list` shows whether the
  token is revoked or expired. A live token is also refused when its account is
  off `MCP_ALLOWED_EMAILS` (logged as `mcp_auth_failed` with `reason: account`).

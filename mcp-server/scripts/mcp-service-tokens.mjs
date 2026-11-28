#!/usr/bin/env node
// Service tokens for the connector's INTERNAL listener (MCP_INTERNAL_LISTEN,
// reached from the `homelab` Docker network through mcp-internal-proxy, at
// http://yearly-mcp:8790/mcp). Runs inside the CONNECTOR's container:
//
//   docker compose exec mcp node scripts/mcp-service-tokens.mjs mint \
//       --name mcp-gateway --user you@example.com --scopes entries:read
//   docker compose exec mcp node scripts/mcp-service-tokens.mjs list
//   docker compose exec mcp node scripts/mcp-service-tokens.mjs set-scopes mcp-gateway entries:read
//   docker compose exec mcp node scripts/mcp-service-tokens.mjs rotate mcp-gateway
//   docker compose exec mcp node scripts/mcp-service-tokens.mjs revoke mcp-gateway
//
// mint options:
//   --user <email>        the Yearly account the token reads as (required).
//                         It must have signed in to the app once and be on
//                         MCP_ALLOWED_EMAILS; both are re-checked on every call.
//   --expires-days <n>    expire after n days (default: never)
//
// The token is printed ONCE, by mint and rotate. Only its SHA-256 is stored.
// set-scopes and revoke take effect on the token's next call.
//
// A service token is accepted ONLY on the internal listener; the public
// (Funnel) and private (consent) listeners refuse it, and OAuth tokens are
// refused on the internal one.
//
// It reads MCP_STORE_PATH (the connector's own database, read-write),
// MCP_APP_DB_PATH (the app's, opened read-only) and MCP_ALLOWED_EMAILS, which
// the mcp container already has. It does not load config.ts, so it works
// whether or not the public side is configured.
let lib, storeLib, appdbLib
try {
  lib = await import("../dist/service-tokens.js")
  storeLib = await import("../dist/store.js")
  appdbLib = await import("../dist/appdb.js")
} catch {
  console.error("dist/ not found. Run `npm run build` first, or run this inside the connector's container.")
  process.exit(1)
}

const storePath = process.env.MCP_STORE_PATH
const appDbPath = process.env.MCP_APP_DB_PATH
if (!storePath || !appDbPath) {
  console.error(
    "MCP_STORE_PATH / MCP_APP_DB_PATH are not set. Run this inside the connector:\n" +
      "  docker compose exec mcp node scripts/mcp-service-tokens.mjs list"
  )
  process.exit(1)
}
const allowed = new Set(
  (process.env.MCP_ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
)

const store = storeLib.openStore(storePath)
const appDb = appdbLib.appDbOpener(appDbPath)

const argv = process.argv.slice(2)
const flags = {}
const positional = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith("--")) {
    flags[a.slice(2)] = argv[i + 1]
    i++
  } else {
    positional.push(a)
  }
}
const [command = "list", ...rest] = positional

function fail(message) {
  console.error(message)
  process.exitCode = 1
}

const iso = (ms) => (ms ? new Date(ms).toISOString().replace(/\.\d+Z$/, "Z") : null)

function printToken(token, row) {
  console.log(`Token '${row.name}' for ${row.email}`)
  console.log(`  scopes  ${row.scopes.join(" ")}`)
  console.log(`  expires ${iso(row.expiresAt) ?? "never"}`)
  console.log("")
  console.log("  " + token)
  console.log("")
  console.log("Shown once. Put it in the gateway's secret store now; only its hash is kept here.")
  console.log("Accepted only on the internal listener: http://yearly-mcp:8790/mcp from `homelab`.")
}

function state(t) {
  if (t.revokedAt) return `REVOKED ${iso(t.revokedAt)}`
  if (t.expiresAt && t.expiresAt <= Date.now()) return "EXPIRED"
  return "ACTIVE"
}

function main() {
  switch (command) {
    case "mint": {
      if (!flags.name || !flags.user || !flags.scopes) {
        return fail("Usage: mint --name <name> --user <email> --scopes entries:read [--expires-days <n>]")
      }
      let expiresAt = null
      if (flags["expires-days"] !== undefined) {
        const days = Number(flags["expires-days"])
        if (!Number.isInteger(days) || days < 1) return fail("--expires-days must be a whole number of days, 1 or more.")
        expiresAt = Date.now() + days * 86_400_000
      }
      const scopes = lib.parseServiceScopes(flags.scopes)
      const { token, row } = lib.mintServiceToken(store, appDb(), allowed, {
        email: flags.user,
        name: flags.name,
        scopes,
        expiresAt,
      })
      return printToken(token, row)
    }
    case "rotate": {
      const [name] = rest
      if (!name) return fail("Usage: rotate <name>")
      const { token, row } = lib.rotateServiceToken(store, appDb(), allowed, name)
      console.log("The previous token is revoked; its next call fails with 401.\n")
      return printToken(token, row)
    }
    case "set-scopes": {
      const [name, ...scopeWords] = rest
      if (!name || scopeWords.length === 0) return fail('Usage: set-scopes <name> "scope scope ..."')
      const row = lib.setServiceTokenScopes(store, name, lib.parseServiceScopes(scopeWords.join(" ")))
      console.log(`'${row.name}' now has: ${row.scopes.join(" ")}. Takes effect on its next call.`)
      return
    }
    case "revoke": {
      const [name] = rest
      if (!name) return fail("Usage: revoke <name>")
      const count = lib.revokeServiceToken(store, name)
      if (count === 0) return fail(`No live token named '${name}'.`)
      console.log(`Revoked '${name}'. Its next call fails with 401. Nothing else is affected.`)
      return
    }
    case "list": {
      const rows = lib.listServiceTokens(store)
      if (rows.length === 0) {
        console.log("No service tokens have been minted.")
        return
      }
      for (const t of rows) {
        console.log(`  name    ${t.name}`)
        console.log(`  state   ${state(t)}`)
        console.log(`  user    ${t.email}`)
        console.log(`  scopes  ${t.scopes.join(" ") || "(none)"}`)
        console.log(`  minted  ${iso(t.createdAt)}`)
        console.log(`  expires ${iso(t.expiresAt) ?? "never"}`)
        console.log(`  used    ${iso(t.lastUsedAt) ?? "never"}`)
        console.log("")
      }
      return
    }
    default:
      return fail(`Unknown command '${command}'. Commands: mint, list, set-scopes, rotate, revoke.`)
  }
}

try {
  main()
} catch (err) {
  fail(err instanceof Error ? err.message : String(err))
} finally {
  store.close()
}

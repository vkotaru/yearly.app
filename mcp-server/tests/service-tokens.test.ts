// The internal listener and its service tokens, through the real HTTP layer:
// the same createRequestListener main.ts wires up, over a loopback port
// standing in for each socket.
import { after, test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { APP_DB, appDb, config, seedEntry, seedUser, startServer, store } from "./helpers.js"

const svc = await import("../src/service-tokens.js")
const { issueToken } = await import("../src/tokens.js")

const INTERNAL_HOST = "yearly-mcp:8790"
const erin = seedUser("g-erin", "erin@example.com", "Erin")
const frank = seedUser("g-frank", "frank@example.com", "Frank")
config.ALLOWED_EMAILS.add("erin@example.com")
config.ALLOWED_EMAILS.add("frank@example.com")
seedEntry({ user_id: erin, title: "Erin's trip", month: 6, day_start: 20, day_end: 22 })
seedEntry({ user_id: frank, title: "Frank's secret", month: 6, day_start: 20, day_end: 22, is_private: 1 })

const internal = await startServer("internal")
const pub = await startServer("public")
after(() => {
  internal.server.close()
  pub.server.close()
})
const portOf = (base: string) => Number(new URL(base).port)

interface Reply {
  status: number
  body: string
  headers: Record<string, string | string[] | undefined>
  json: () => any // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** Raw HTTP, because fetch() will not let a test choose the Host header. */
function send(
  base: string,
  method: string,
  path: string,
  opts: { host?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<Reply> {
  const port = portOf(base)
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          host: opts.host ?? `127.0.0.1:${port}`,
          accept: "application/json, text/event-stream",
          ...(payload ? { "content-type": "application/json" } : {}),
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let raw = ""
        res.on("data", (c) => (raw += c))
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: raw, headers: res.headers, json: () => JSON.parse(raw) })
        )
      }
    )
    req.on("error", reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const rpc = (base: string, token: string, method: string, params: unknown = {}, host?: string) =>
  send(base, "POST", "/mcp", { token, host, body: { jsonrpc: "2.0", id: 1, method, params } })
const callInternal = (token: string, method: string, params: unknown = {}) =>
  rpc(internal.base, token, method, params, INTERNAL_HOST)

let n = 0
function mint(email = "erin@example.com", scopes = ["entries:read"], name = `gw-${++n}`) {
  return svc.mintServiceToken(store, appDb(), config.ALLOWED_EMAILS, { email, name, scopes }).token
}

test("a service token reads, as its own account, on the internal listener", async () => {
  const token = mint()
  assert.ok(token.startsWith(svc.SERVICE_TOKEN_PREFIX))

  const list = await callInternal(token, "tools/list")
  assert.equal(list.status, 200, list.body)
  assert.deepEqual(
    list.json().result.tools.map((t: { name: string }) => t.name).sort(),
    ["find_free_days", "get_entry", "list_entries", "year_overview"]
  )
  const call = await callInternal(token, "tools/call", {
    name: "list_entries",
    arguments: { startDate: "2026-06-01", endDate: "2026-06-30" },
  })
  const titles = call.json().result.structuredContent.entries.map((e: { title: string }) => e.title)
  assert.ok(titles.includes("Erin's trip"))
  assert.ok(!titles.includes("Frank's secret"), "another user's private entry must stay hidden")

  // Only the hash is stored.
  const rows = store.prepare(`SELECT token_hash FROM mcp_service_tokens`).all() as { token_hash: string }[]
  assert.ok(rows.every((r) => r.token_hash !== token && r.token_hash.length === 64))
})

test("OAuth access tokens are refused on the internal listener, with no OAuth discovery", async () => {
  const oauth = await issueToken(store, {
    userId: erin,
    googleSub: "g-erin",
    clientDbId: null,
    name: "Claude",
    scopes: ["entries:read"],
  })
  // The same token is good on the public listener…
  assert.equal((await rpc(pub.base, oauth.accessToken, "tools/list")).status, 200)
  // …and refused on the internal one, pointing at nothing.
  const r = await callInternal(oauth.accessToken, "tools/list")
  assert.equal(r.status, 401)
  assert.ok(!String(r.headers["www-authenticate"]).includes("resource_metadata"))
})

test("service tokens are refused on the public listener, whatever the Host", async () => {
  const token = mint()
  assert.equal((await rpc(pub.base, token, "tools/list")).status, 401)
  assert.equal((await rpc(pub.base, token, "tools/list", {}, INTERNAL_HOST)).status, 401)
})

test("revoking stops a token on its next call; rotating keeps name and scopes", async () => {
  const token = mint(undefined, undefined, "mcp-gateway")
  assert.equal((await callInternal(token, "tools/list")).status, 200)
  const { token: fresh, row } = svc.rotateServiceToken(store, appDb(), config.ALLOWED_EMAILS, "mcp-gateway")
  assert.deepEqual(row.scopes, ["entries:read"])
  assert.equal((await callInternal(token, "tools/list")).status, 401)
  assert.equal((await callInternal(fresh, "tools/list")).status, 200)
  assert.equal(svc.revokeServiceToken(store, "mcp-gateway"), 1)
  assert.equal((await callInternal(fresh, "tools/list")).status, 401)
})

test("expired tokens are refused", async () => {
  const token = mint(undefined, undefined, "short")
  store.prepare(`UPDATE mcp_service_tokens SET expires_at = ? WHERE name = 'short'`).run(Date.now() - 1000)
  assert.equal((await callInternal(token, "tools/list")).status, 401)
})

test("removing the address from MCP_ALLOWED_EMAILS cuts the token off at the next call", async () => {
  const token = mint("frank@example.com")
  assert.equal((await callInternal(token, "tools/list")).status, 200)
  config.ALLOWED_EMAILS.delete("frank@example.com")
  try {
    assert.equal((await callInternal(token, "tools/list")).status, 401)
  } finally {
    config.ALLOWED_EMAILS.add("frank@example.com")
  }
})

test("a token is pinned to the Google account it was minted for", async () => {
  const token = mint("frank@example.com")
  // Stands in for the app re-linking the address to another Google account.
  store.prepare(`UPDATE mcp_service_tokens SET google_sub = 'g-someone-else' WHERE email = 'frank@example.com'`).run()
  assert.equal((await callInternal(token, "tools/list")).status, 401)
})

test("minting validates names, scopes, the allowlist and the account; one live token per name", () => {
  assert.throws(() => svc.parseServiceScopes("offline_access"), /Unknown scope/)
  assert.throws(() => svc.parseServiceScopes("entries:read admin"), /Unknown scope/)
  assert.throws(() => svc.parseServiceScopes(" "), /At least one/)
  assert.deepEqual(svc.parseServiceScopes("entries:read, entries:read"), ["entries:read"])
  assert.throws(() => mint(undefined, undefined, "Bad Name"), /lower-case/)
  assert.throws(() => mint("mallory@example.com"), /not on MCP_ALLOWED_EMAILS/)
  config.ALLOWED_EMAILS.add("ghost@example.com")
  assert.throws(() => mint("ghost@example.com"), /No Yearly account/)
  mint(undefined, undefined, "dup")
  assert.throws(() => mint(undefined, undefined, "dup"), /already exists/)
  svc.revokeServiceToken(store, "dup")
  mint(undefined, undefined, "dup") // free again after a revoke
})

test("narrowing scopes takes effect on the next call", async () => {
  const token = mint(undefined, undefined, "narrow")
  // Simulate a retired scope lingering on a row: it grants nothing.
  store.prepare(`UPDATE mcp_service_tokens SET scopes = 'entries:write' WHERE name = 'narrow'`).run()
  // No tools at all: the SDK answers tools/list with an error, and a call is refused.
  const listed = (await callInternal(token, "tools/list")).json()
  assert.ok(listed.error || listed.result.tools.length === 0, JSON.stringify(listed))
  const call = (await callInternal(token, "tools/call", { name: "list_entries", arguments: {} })).json()
  assert.ok(call.error || call.result?.isError, JSON.stringify(call))
  svc.setServiceTokenScopes(store, "narrow", ["entries:read"])
  assert.equal((await callInternal(token, "tools/list")).json().result.tools.length, 4)
})

test("audit rows carry the service token's id", async () => {
  const token = mint(undefined, undefined, "audited")
  await callInternal(token, "tools/call", { name: "year_overview", arguments: { year: 2026 } })
  const id = (store.prepare(`SELECT id FROM mcp_service_tokens WHERE name = 'audited'`).get() as { id: number }).id
  const audit = store.prepare(`SELECT * FROM mcp_audit WHERE jti = ?`).all(`svc:${id}`)
  assert.equal(audit.length, 1)
})

test("the internal listener serves only /mcp and /healthz, and only to its own hostname", async () => {
  const health = await send(internal.base, "GET", "/healthz", { host: INTERNAL_HOST })
  assert.equal(health.status, 200)
  for (const path of [
    "/authorize",
    "/token",
    "/register",
    "/revoke",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
  ]) {
    assert.equal((await send(internal.base, "GET", path, { host: INTERNAL_HOST })).status, 404, path)
    assert.equal((await send(internal.base, "POST", path, { host: INTERNAL_HOST, body: {} })).status, 404, path)
  }
  // The same paths exist on the public listener, so the 404s above are the split, not a typo.
  assert.equal((await send(pub.base, "GET", "/.well-known/oauth-protected-resource")).status, 200)

  const token = mint()
  assert.equal((await rpc(internal.base, token, "tools/list", {}, "evil.example:8790")).status, 421)
  // A forwarded header changes nothing there: nothing on this path sets one.
  const forged = await send(internal.base, "GET", "/healthz", {
    host: "evil.example",
    headers: { "x-forwarded-host": INTERNAL_HOST },
  })
  assert.equal(forged.status, 421)
})

test("OAuth revoke-all leaves service tokens alone", async () => {
  const token = mint()
  store.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE revoked_at IS NULL`).run(Date.now())
  assert.equal((await callInternal(token, "tools/list")).status, 200)
})

// ── Configuration: internal-only, and fail closed ──────────

const mcpDir = join(dirname(fileURLToPath(import.meta.url)), "..")
const tsx = join(mcpDir, "node_modules/.bin/tsx")

function runMain(env: Record<string, string>, ms = 4000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const clean: Record<string, string> = { PATH: process.env.PATH ?? "" }
    const child = execFile(tsx, ["src/main.ts"], { cwd: mcpDir, env: { ...clean, ...env }, timeout: ms }, (err, so, se) =>
      resolve({ code: child.exitCode, out: `${so}${se}` })
    )
  })
}

test("with neither surface configured the connector refuses to start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yearly-mcp-cfg-"))
  const r = await runMain({
    MCP_ALLOWED_EMAILS: "erin@example.com",
    MCP_APP_DB_PATH: APP_DB,
    MCP_STORE_PATH: join(dir, "mcp.db"),
  })
  assert.notEqual(r.code, 0)
  assert.match(r.out, /Nothing to serve/)
})

test("internal-only needs no OAuth settings, and serves no OAuth endpoints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yearly-mcp-int-"))
  const socketPath = join(dir, "internal.sock")
  const child = execFile(tsx, ["src/main.ts"], {
    cwd: mcpDir,
    env: {
      PATH: process.env.PATH ?? "",
      MCP_ALLOWED_EMAILS: "erin@example.com",
      MCP_APP_DB_PATH: APP_DB,
      MCP_STORE_PATH: join(dir, "mcp.db"),
      MCP_INTERNAL_LISTEN: `unix:${socketPath}`,
    },
  })
  let out = ""
  child.stdout?.on("data", (c) => (out += c))
  child.stderr?.on("data", (c) => (out += c))
  try {
    for (let i = 0; i < 100 && !out.includes("mcp_listening"); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(out.includes("mcp_listening"), out)
    const get = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ socketPath, path, headers: { host: INTERNAL_HOST } }, (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on("error", reject)
        req.end()
      })
    assert.equal(await get("/healthz"), 200)
    assert.equal(await get("/.well-known/oauth-authorization-server"), 404)
  } finally {
    child.kill("SIGTERM")
  }
})

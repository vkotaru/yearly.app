// Test harness. config.ts reads the environment at import, so the environment
// is set here BEFORE anything from src/ is imported (dynamically, below).
import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AddressInfo } from "node:net"
import { createServer, type Server } from "node:http"

const serverDir = join(dirname(fileURLToPath(import.meta.url)), "../../server")
const dir = mkdtempSync(join(tmpdir(), "yearly-mcp-test-"))
export const APP_DB = join(dir, "yearly.db")

Object.assign(process.env, {
  MCP_DEV_MODE: "1",
  MCP_PUBLIC_ORIGIN: "https://yearly-mcp.example.ts.net",
  MCP_TOKEN_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  MCP_GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
  MCP_ALLOWED_EMAILS: "alice@example.com,bob@example.com",
  MCP_APP_DB_PATH: APP_DB,
  MCP_STORE_PATH: join(dir, "mcp.db"),
  MCP_LISTEN: "127.0.0.1:9", // unused: tests start their own servers
  MCP_TIMEZONE: "UTC",
})

// The APP's own schema and migrations (server/src/db.ts), so the connector is
// tested against the real tables rather than a copy that could drift. Run in a
// child process: loading the app's better-sqlite3 into this one would put two
// native builds of it in one process. Test-only — the connector's runtime never
// touches server/.
execFileSync(join(serverDir, "node_modules/.bin/tsx"), ["src/db.ts"], {
  cwd: serverDir,
  env: { ...process.env, DATABASE_PATH: APP_DB },
  stdio: "inherit",
})
const { default: Database } = await import("better-sqlite3")
const app = new Database(APP_DB)
/** A read-write handle for seeding, standing in for the app. */
export const appWriter = app

const { openStore } = await import("../src/store.js")
const { appDbOpener } = await import("../src/appdb.js")
const { createRequestListener } = await import("../src/server.js")
export const config = await import("../src/config.js")
export const tools = await import("../src/tools.js")
export const queries = await import("../src/queries.js")

export const store = openStore(join(dir, "mcp.db"))
export const appDb = appDbOpener(APP_DB)

/** Fake Google: the "ID token" is JSON, and the nonce must match like the real check. */
export async function fakeVerifyGoogle(idToken: string, nonce: string) {
  try {
    const t = JSON.parse(idToken) as { sub: string; email: string; nonce: string }
    return t.nonce === nonce ? { sub: t.sub, email: t.email } : null
  } catch {
    return null
  }
}

export const deps = { store, appDb, verifyGoogle: fakeVerifyGoogle, now: () => new Date("2026-06-15T12:00:00Z") }

export function seedUser(googleId: string, email: string, name: string): number {
  const r = app.prepare(`INSERT INTO users (google_id, email, name) VALUES (?, ?, ?)`).run(googleId, email, name)
  return Number(r.lastInsertRowid)
}

export function seedEntry(fields: Record<string, unknown>): number {
  const row = {
    year: 2026,
    month: 6,
    end_month: null,
    day_start: 1,
    day_end: 1,
    row_index: 0,
    title: "",
    description: "",
    category: "",
    is_private: 0,
    is_tentative: 0,
    deleted_at: null,
    ...fields,
  }
  if (row.end_month === null) row.end_month = row.month
  const cols = Object.keys(row)
  const r = app
    .prepare(`INSERT INTO entries (${cols.join(", ")}) VALUES (${cols.map((c) => `@${c}`).join(", ")})`)
    .run(row)
  return Number(r.lastInsertRowid)
}

export async function startServer(surface: "all" | "public" | "private" | "internal" = "all"): Promise<{ server: Server; base: string }> {
  const server = createServer(createRequestListener(deps, surface))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  return { server, base: `http://127.0.0.1:${port}` }
}

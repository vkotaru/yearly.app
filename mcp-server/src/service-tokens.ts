import { createHash, randomBytes } from "node:crypto"
import type { AppDb } from "./appdb.js"
import { appUserByEmail, appUserById } from "./queries.js"
import { TOOL_SCOPES } from "./scopes.js"
import type { Store } from "./store.js"
import type { VerifyResult } from "./tokens.js"

// ──────────────────────────────────────────────────────────
// Service tokens: the credential for the INTERNAL listener only.
//
// An MCP gateway (another compose project on this server, on the
// `homelab` Docker network) signs the owner in once, publicly, and calls this
// connector on their behalf. It cannot do the interactive Google consent and
// cannot hold a token that expires hourly. These are its credentials, with the
// properties the OAuth tokens have and nothing more:
//
//   - Opaque, random, 256-bit, SHA-256 at rest. Shown once, at mint.
//   - Bound to one Yearly account (users.id + google_id) chosen at mint.
//   - Scopes re-read from the row on EVERY call, so narrowing (set-scopes) or
//     revoking takes effect on the next request.
//   - Only TOOL scopes. No offline_access: there is nothing to refresh.
//   - The same account check as an OAuth token (tokens.ts accountStillAllowed):
//     the user row still exists, is still the same Google account, and the
//     address is still on MCP_ALLOWED_EMAILS. Removing it cuts the token off.
//   - Accepted ONLY on MCP_INTERNAL_LISTEN. server.ts picks the verifier from
//     the listener: the internal one calls verifyServiceToken and nothing
//     else; every other listener verifies JWTs and never calls this.
//
// This module must not import config.ts: scripts/mcp-service-tokens.mjs loads
// it (from dist/) in an operator shell, where the connector's full
// configuration need not validate. The allowlist is passed in instead.
// ──────────────────────────────────────────────────────────

/** Recognisable in a log or a leaked .env, and never a valid JWT. */
export const SERVICE_TOKEN_PREFIX = "yrsvc_"

export const SERVICE_TOKEN_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/

const TOOL_SCOPE_SET = new Set<string>(TOOL_SCOPES)

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

/** "a b", "a,b" or "a, b" → validated, de-duplicated tool scopes. Throws on anything else. */
export function parseServiceScopes(input: string): string[] {
  const requested = input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  const unknown = requested.filter((s) => !TOOL_SCOPE_SET.has(s))
  if (unknown.length > 0) {
    throw new Error(`Unknown scope(s): ${unknown.join(", ")}. Valid: ${TOOL_SCOPES.join(" ")}`)
  }
  const unique = [...new Set(requested)]
  if (unique.length === 0) throw new Error("At least one scope is required.")
  return unique
}

export interface ServiceTokenRow {
  id: number
  name: string
  userId: number
  email: string
  scopes: string[]
  createdAt: number
  lastUsedAt: number | null
  expiresAt: number | null
  revokedAt: number | null
}

interface DbRow {
  id: number
  name: string
  token_hash: string
  user_id: number
  google_sub: string
  email: string
  scopes: string
  created_at: number
  last_used_at: number | null
  expires_at: number | null
  revoked_at: number | null
}

function toRow(r: DbRow): ServiceTokenRow {
  return {
    id: r.id,
    name: r.name,
    userId: r.user_id,
    email: r.email,
    scopes: r.scopes.split(" ").filter(Boolean),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
  }
}

export function isLive(row: { revoked_at?: number | null; expires_at?: number | null }, now = Date.now()): boolean {
  return !row.revoked_at && (!row.expires_at || row.expires_at > now)
}

function liveByName(store: Store, name: string): DbRow | null {
  const rows = store
    .prepare(`SELECT * FROM mcp_service_tokens WHERE name = ? AND revoked_at IS NULL`)
    .all(name) as DbRow[]
  return rows.find((r) => isLive(r)) ?? null
}

function normalise(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * Mint a token for the Yearly account with this email. Returns the token itself
 * exactly once; only its hash is kept. Refuses an account that is not on the
 * allowlist (it would be refused on every call anyway), and a name that already
 * has a live token — rotate it instead, so two copies of "mcp-gateway" can
 * never be live at the same time.
 */
export function mintServiceToken(
  store: Store,
  appDb: AppDb,
  allowedEmails: ReadonlySet<string>,
  params: { email: string; name: string; scopes: string[]; expiresAt?: number | null }
): { token: string; row: ServiceTokenRow } {
  if (!SERVICE_TOKEN_NAME_RE.test(params.name)) {
    throw new Error("Name must be lower-case letters, digits and hyphens (max 48), e.g. mcp-gateway.")
  }
  const scopes = parseServiceScopes(params.scopes.join(" "))
  const email = normalise(params.email)
  if (!allowedEmails.has(email)) {
    throw new Error(`${email} is not on MCP_ALLOWED_EMAILS, so its token would be refused on every call.`)
  }
  const user = appUserByEmail(appDb, email)
  if (!user) throw new Error(`No Yearly account with email ${email}. Sign in to the app once first.`)
  if (liveByName(store, params.name)) {
    throw new Error(`A live token named '${params.name}' already exists. Use rotate, or revoke it first.`)
  }
  const token = SERVICE_TOKEN_PREFIX + randomBytes(32).toString("base64url")
  const info = store
    .prepare(
      `INSERT INTO mcp_service_tokens (name, token_hash, user_id, google_sub, email, scopes, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(params.name, sha256(token), user.id, user.google_id, email, scopes.join(" "), Date.now(), params.expiresAt ?? null)
  const row = store.prepare(`SELECT * FROM mcp_service_tokens WHERE id = ?`).get(info.lastInsertRowid) as DbRow
  return { token, row: toRow(row) }
}

/** Revoke the live token with this name. Returns how many rows were revoked (0 or 1). */
export function revokeServiceToken(store: Store, name: string): number {
  return store
    .prepare(`UPDATE mcp_service_tokens SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL`)
    .run(Date.now(), name).changes
}

/** Replace the scopes of the live token with this name. Takes effect on its next call. */
export function setServiceTokenScopes(store: Store, name: string, scopes: string[]): ServiceTokenRow {
  const parsed = parseServiceScopes(scopes.join(" "))
  const live = liveByName(store, name)
  if (!live) throw new Error(`No live token named '${name}'.`)
  store
    .prepare(`UPDATE mcp_service_tokens SET scopes = ? WHERE id = ? AND revoked_at IS NULL`)
    .run(parsed.join(" "), live.id)
  return toRow({ ...live, scopes: parsed.join(" ") })
}

/** Revoke the live token with this name and mint its replacement: same account, scopes and expiry. */
export function rotateServiceToken(
  store: Store,
  appDb: AppDb,
  allowedEmails: ReadonlySet<string>,
  name: string
): { token: string; row: ServiceTokenRow } {
  const live = liveByName(store, name)
  if (!live) throw new Error(`No live token named '${name}'. Mint one instead.`)
  revokeServiceToken(store, name)
  return mintServiceToken(store, appDb, allowedEmails, {
    email: live.email,
    name,
    scopes: live.scopes.split(" ").filter(Boolean),
    expiresAt: live.expires_at,
  })
}

export function listServiceTokens(store: Store): ServiceTokenRow[] {
  return (store.prepare(`SELECT * FROM mcp_service_tokens ORDER BY created_at DESC, id DESC`).all() as DbRow[]).map(
    toRow
  )
}

/**
 * Verify a bearer presented on the INTERNAL listener.
 *
 * Refused with the reasons the OAuth path uses: not one of ours (malformed), no
 * row (unknown), revoked, expired, and an account that no longer passes the
 * same check as an OAuth grant (account). Throws if the app database cannot be
 * opened: that is an outage (500), not a bad token.
 */
export function verifyServiceToken(
  store: Store,
  appDb: () => AppDb,
  allowedEmails: ReadonlySet<string>,
  bearer: string
): VerifyResult {
  if (!bearer.startsWith(SERVICE_TOKEN_PREFIX)) return { ok: false, reason: "malformed" }

  const row = store.prepare(`SELECT * FROM mcp_service_tokens WHERE token_hash = ?`).get(sha256(bearer)) as
    | DbRow
    | undefined
  if (!row) return { ok: false, reason: "unknown" }
  if (row.revoked_at) return { ok: false, reason: "revoked" }
  if (row.expires_at && row.expires_at <= Date.now()) return { ok: false, reason: "expired" }

  const user = appUserById(appDb(), row.user_id)
  if (!user || user.google_id !== row.google_sub || !allowedEmails.has(normalise(user.email))) {
    return { ok: false, reason: "account" }
  }

  store.prepare(`UPDATE mcp_service_tokens SET last_used_at = ? WHERE id = ?`).run(Date.now(), row.id)

  return {
    ok: true,
    auth: {
      userId: row.user_id,
      // Intersected with today's tool scopes, so a scope retired from the code
      // grants nothing even while it lingers on an old row.
      scopes: new Set(row.scopes.split(" ").filter((s) => TOOL_SCOPE_SET.has(s))),
      jti: `svc:${row.id}`,
      tokenName: row.name,
    },
  }
}

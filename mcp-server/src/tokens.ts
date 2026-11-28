import { SignJWT, jwtVerify } from "jose"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { ALLOWED_EMAILS, ISSUER, PUBLIC_ENABLED, RESOURCE_URL, TOKEN_SECRET } from "./config.js"
import type { Deps } from "./deps.js"
import { logger } from "./logger.js"
import { appUserById } from "./queries.js"
import { OFFLINE_ACCESS } from "./scopes.js"
import type { Store } from "./store.js"

// ──────────────────────────────────────────────────────────
// MCP access tokens. A separate credential from the app's session cookie:
//
//   1. Its own signing key (MCP_TOKEN_SECRET). The connector never sees the
//      app's JWT_SECRET, so it cannot mint a session the app would accept.
//   2. `aud` = the canonical resource URI (RFC 8707), checked on every call.
//   3. A `jti` looked up on EVERY request, so revocation is one UPDATE and takes
//      effect on the next call instead of within the hour.
//   4. In place of a password epoch (Yearly has no passwords): every call
//      re-checks that the account still exists in the app, is still the same
//      Google account the grant was approved with, and is still on
//      MCP_ALLOWED_EMAILS. Removing an address from the list cuts it off
//      immediately, the same way the app's ALLOWED_EMAILS re-check does.
//
// Every secret is SHA-256 at rest: 256-bit random values have nothing to brute
// force, and per-request bcrypt would be self-inflicted denial of service.
// ──────────────────────────────────────────────────────────

export const ACCESS_TTL_SECONDS = 60 * 60
export const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30

const key = new TextEncoder().encode(TOKEN_SECRET)

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url")
}

/** Length-safe constant-time comparison. */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8")
  const bb = Buffer.from(b, "utf8")
  if (ab.length !== bb.length || ab.length === 0) return false
  return timingSafeEqual(ab, bb)
}

export type TokenFailure = "malformed" | "expired" | "revoked" | "unknown" | "wrong_audience" | "account"

export interface AuthContext {
  userId: number
  /** From the token's row, never from the payload. */
  scopes: Set<string>
  jti: string
  tokenName: string
}

export type VerifyResult = { ok: true; auth: AuthContext } | { ok: false; reason: TokenFailure }

/**
 * The account a grant was made for may still use it: the user row exists, is
 * the same Google account, and is on the allowlist. Throws if the app database
 * cannot be opened — that is an outage (500), not a bad token (401), and a 401
 * would send Claude back through consent for nothing.
 */
export function accountStillAllowed(deps: Deps, userId: number, googleSub: string): boolean {
  const user = appUserById(deps.appDb(), userId)
  if (!user || user.google_id !== googleSub) return false
  return ALLOWED_EMAILS.has(user.email.trim().toLowerCase())
}

export interface IssuedToken {
  accessToken: string
  /** Only when the grant holds offline_access; the consent page promises no more. */
  refreshToken: string | null
  jti: string
  expiresIn: number
  scopes: string[]
}

/** Mint an access token (+ refresh token) and write the row that makes it revocable — row first. */
export async function issueToken(
  store: Store,
  params: { userId: number; googleSub: string; clientDbId: number | null; name: string; scopes: string[] }
): Promise<IssuedToken> {
  const jti = randomToken(16)
  const refreshToken = params.scopes.includes(OFFLINE_ACCESS) ? randomToken(32) : null
  const now = Date.now()

  store
    .prepare(
      `INSERT INTO mcp_tokens (jti, user_id, google_sub, client_id, name, scopes, refresh_token_hash,
                               expires_at, refresh_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      jti,
      params.userId,
      params.googleSub,
      params.clientDbId,
      params.name,
      params.scopes.join(" "),
      refreshToken ? sha256(refreshToken) : null,
      now + ACCESS_TTL_SECONDS * 1000,
      refreshToken ? now + REFRESH_TTL_SECONDS * 1000 : null,
      now
    )

  const accessToken = await new SignJWT({ scope: params.scopes.join(" ") })
    .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
    .setSubject(String(params.userId))
    .setIssuer(ISSUER)
    .setAudience(RESOURCE_URL)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
    .sign(key)

  return { accessToken, refreshToken, jti, expiresIn: ACCESS_TTL_SECONDS, scopes: params.scopes }
}

interface TokenRow {
  id: number
  jti: string
  user_id: number
  google_sub: string
  client_id: number | null
  name: string
  scopes: string
  revoked_at: number | null
  expires_at: number
  refresh_expires_at: number | null
  created_at: number
}

/** Signature/issuer/audience/expiry, then the live row, then the account. Scopes come from the row. */
export async function verifyAccessToken(deps: Deps, token: string): Promise<VerifyResult> {
  // With the public side off there is no signing key and no grant to verify.
  if (!PUBLIC_ENABLED) return { ok: false, reason: "malformed" }
  let jti: string
  let sub: string
  try {
    const { payload } = await jwtVerify(token, key, { issuer: ISSUER, audience: RESOURCE_URL })
    if (typeof payload.jti !== "string" || typeof payload.sub !== "string") return { ok: false, reason: "malformed" }
    jti = payload.jti
    sub = payload.sub
  } catch (err) {
    const code = (err as { code?: string })?.code
    if (code === "ERR_JWT_EXPIRED") return { ok: false, reason: "expired" }
    if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED") return { ok: false, reason: "wrong_audience" }
    return { ok: false, reason: "malformed" }
  }

  const row = deps.store.prepare(`SELECT * FROM mcp_tokens WHERE jti = ?`).get(jti) as TokenRow | undefined
  if (!row) return { ok: false, reason: "unknown" }
  if (row.revoked_at) return { ok: false, reason: "revoked" }
  if (row.expires_at <= Date.now()) return { ok: false, reason: "expired" }
  if (String(row.user_id) !== sub) return { ok: false, reason: "malformed" }
  if (!accountStillAllowed(deps, row.user_id, row.google_sub)) return { ok: false, reason: "account" }

  deps.store.prepare(`UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?`).run(Date.now(), row.id)

  return {
    ok: true,
    auth: { userId: row.user_id, scopes: new Set(row.scopes.split(" ").filter(Boolean)), jti, tokenName: row.name },
  }
}

/**
 * Exchange a refresh token for a new pair, rotating both (single use).
 *
 * A refresh token presented AGAIN after rotation means two parties hold it, and
 * which one is presenting cannot be known — so every live token for that user
 * and client is revoked and the user re-authorizes (OAuth 2.1 §4.3.1).
 */
export async function rotateRefreshToken(
  deps: Deps,
  refreshToken: string,
  presentedClientId: string | null
): Promise<IssuedToken | null> {
  const { store } = deps
  const row = store
    .prepare(
      `SELECT t.*, c.client_id AS client_public_id
       FROM mcp_tokens t LEFT JOIN mcp_clients c ON c.id = t.client_id
       WHERE t.refresh_token_hash = ?`
    )
    .get(sha256(refreshToken)) as (TokenRow & { client_public_id: string | null }) | undefined
  if (!row) return null

  if (row.revoked_at) {
    logger.error("mcp_refresh_token_reused", { userId: row.user_id, clientId: row.client_public_id })
    store
      .prepare(
        `UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND client_id IS ? AND revoked_at IS NULL`
      )
      .run(Date.now(), row.user_id, row.client_id)
    return null
  }
  if (presentedClientId && row.client_public_id && row.client_public_id !== presentedClientId) {
    logger.warn("mcp_refresh_client_mismatch", { issuedTo: row.client_public_id, presentedBy: presentedClientId })
    return null
  }
  if (!row.refresh_expires_at || row.refresh_expires_at <= Date.now()) return null
  if (!accountStillAllowed(deps, row.user_id, row.google_sub)) {
    store.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(Date.now(), row.id)
    return null
  }

  // Exactly one of two simultaneous refreshes wins this UPDATE.
  const rotated = store
    .prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
    .run(Date.now(), row.id)
  if (rotated.changes === 0) return null

  return issueToken(store, {
    userId: row.user_id,
    googleSub: row.google_sub,
    clientDbId: row.client_id,
    name: row.name,
    scopes: row.scopes.split(" ").filter(Boolean),
  })
}

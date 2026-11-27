import { createHash, createHmac, randomBytes } from "node:crypto"
import {
  ALLOWED_EMAILS,
  ALLOWED_REDIRECT_URIS,
  ALLOW_LOOPBACK_REDIRECT,
  AUTHORIZATION_ENDPOINT,
  GOOGLE_CLIENT_ID,
  ISSUER,
  MAX_REGISTERED_CLIENTS,
  REGISTRATION_ENDPOINT,
  RESOURCE_URL,
  REVOCATION_ENDPOINT,
  TOKEN_ENDPOINT,
  TOKEN_SECRET,
} from "./config.js"
import type { Deps } from "./deps.js"
import { googleNonceFor } from "./google.js"
import { BodyTooLarge, NO_STORE, Router, html, json, parseForm, readBody, send, type Ctx } from "./http.js"
import { logger } from "./logger.js"
import { appUserByGoogleId } from "./queries.js"
import { LIMITS, rateLimit } from "./ratelimit.js"
import { SCOPE_DESCRIPTIONS, SUPPORTED_SCOPES, parseScopes, serializeScopes } from "./scopes.js"
import { consentPage, errorPage } from "./templates.js"
import { constantTimeEqual, issueToken, randomToken, rotateRefreshToken, sha256 } from "./tokens.js"

// ──────────────────────────────────────────────────────────
// OAuth 2.1, hardened, following the mcp-connector skill (§5). The consent
// step signs in with Google rather than asking for a password, because Yearly
// has no passwords (see google.ts).
//
// Public clients only, PKCE S256 only, exact redirect URIs from a fixed
// allowlist, single-use hashed auth codes (60 s), rotating hashed refresh
// tokens. The consent screen has no session: one page, one POST, and the
// Google sign-in in that POST is both the authentication and the approval.
// ──────────────────────────────────────────────────────────

const AUTH_CODE_TTL_MS = 60_000
const CONSENT_TOKEN_TTL_MS = 10 * 60_000

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
} as const

function oauthError(ctx: Ctx, error: string, description: string, status = 400): void {
  json(ctx.res, status, { error, error_description: description }, { ...CORS, ...NO_STORE })
}

// ── Redirect URIs ──────────────────────────────────────────

/**
 * The allowlist that makes a stolen auth code unredeemable: a code can only be
 * delivered to Anthropic's callback or to the user's own loopback. RFC 8252
 * §7.3: a native client binds an ephemeral port, so loopback ignores the port.
 */
export function isAllowedRedirectUri(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.hash) return false
  if (url.protocol === "https:") return ALLOWED_REDIRECT_URIS.has(raw)
  if (url.protocol === "http:" && ALLOW_LOOPBACK_REDIRECT) {
    return url.hostname === "127.0.0.1" || url.hostname === "[::1]" || url.hostname === "::1"
  }
  return false
}

// ── The consent token ──────────────────────────────────────

interface Grant {
  clientDbId: number
  clientId: string
  clientName: string
  redirectUri: string
  codeChallenge: string
  scopes: string[]
  state: string | null
  resource: string | null
}

/**
 * A CSRF token that also PINS EVERY PARAMETER OF THE GRANT, so what is approved
 * is exactly what was displayed: change any field between the page and the
 * POST and the MAC fails. Its hash is also the Google sign-in nonce, which ties
 * the ID token to this one page.
 */
function consentPayload(g: Grant, expiresAt: number): string {
  return [g.clientDbId, g.redirectUri, g.codeChallenge, serializeScopes(g.scopes), g.resource ?? "", expiresAt].join(
    " "
  )
}

function signConsentToken(g: Grant): string {
  const expiresAt = Date.now() + CONSENT_TOKEN_TTL_MS
  const mac = createHmac("sha256", TOKEN_SECRET).update(consentPayload(g, expiresAt)).digest("base64url")
  return `${expiresAt}.${mac}`
}

function verifyConsentToken(token: string, g: Grant): boolean {
  const dot = token.indexOf(".")
  if (dot === -1) return false
  const expiresAt = Number(token.slice(0, dot))
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false
  const expected = createHmac("sha256", TOKEN_SECRET).update(consentPayload(g, expiresAt)).digest("base64url")
  return constantTimeEqual(token.slice(dot + 1), expected)
}

// ── Grant validation, shared by GET and POST ───────────────

type Validated =
  | { ok: true; grant: Grant }
  | { ok: false; kind: "page"; title: string; detail: string; status: number }
  | { ok: false; kind: "redirect"; redirectUri: string; state: string | null; error: string; detail: string }

interface ClientRow {
  id: number
  client_id: string
  client_name: string
  redirect_uris: string
}

function validateGrant(deps: Deps, params: URLSearchParams): Validated {
  const fail = (title: string, detail: string, status = 400): Validated => ({ ok: false, kind: "page", title, detail, status })

  const clientId = params.get("client_id")
  if (!clientId) return fail("Invalid request", "Missing client_id.")
  const client = deps.store.prepare(`SELECT * FROM mcp_clients WHERE client_id = ?`).get(clientId) as
    | ClientRow
    | undefined
  if (!client) return fail("Unknown client", "That client_id is not registered.")

  const redirectUri = params.get("redirect_uri")
  if (!redirectUri) return fail("Invalid request", "Missing redirect_uri.")
  // Exact match against what was registered, and re-checked against the
  // allowlist so narrowing it applies to clients that registered earlier.
  const registered = JSON.parse(client.redirect_uris) as string[]
  if (!registered.includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
    return fail("Invalid redirect", "That redirect_uri is not registered for this client. Nothing has been granted.")
  }

  // Past here the redirect target is trusted, so errors go back to the client.
  const state = params.get("state")
  const bounce = (error: string, detail: string): Validated => ({ ok: false, kind: "redirect", redirectUri, state, error, detail })

  if (params.get("response_type") !== "code") return bounce("unsupported_response_type", "Only 'code' is supported.")
  const codeChallenge = params.get("code_challenge")
  if (!codeChallenge || codeChallenge.length < 43 || codeChallenge.length > 128) {
    return bounce("invalid_request", "A valid PKCE code_challenge is required.")
  }
  // OAuth 2.1 removes "plain"; allowing it would make PKCE decorative.
  if (params.get("code_challenge_method") !== "S256") return bounce("invalid_request", "code_challenge_method must be S256.")

  const resource = params.get("resource") || null
  if (resource && resource.replace(/\/+$/, "") !== RESOURCE_URL) {
    // A wrong resource surfaces in Claude as a generic connection error, so
    // the received-vs-expected pair is logged where it can be found.
    logger.warn("mcp_resource_mismatch", { received: resource, expected: RESOURCE_URL })
    return bounce("invalid_target", `Unknown resource. This server issues tokens for ${RESOURCE_URL} only.`)
  }

  return {
    ok: true,
    grant: {
      clientDbId: client.id,
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri,
      codeChallenge,
      scopes: parseScopes(params.get("scope")),
      state,
      resource,
    },
  }
}

function redirectBack(ctx: Ctx, redirectUri: string, state: string | null, extra: Record<string, string>): void {
  const url = new URL(redirectUri)
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v)
  if (state) url.searchParams.set("state", state)
  send(ctx.res, 302, null, { Location: url.toString(), ...NO_STORE })
}

function respondInvalid(ctx: Ctx, v: Validated): void {
  if (v.ok) return
  if (v.kind === "page") html(ctx.res, v.status, errorPage(v.title, v.detail))
  else redirectBack(ctx, v.redirectUri, v.state, { error: v.error, error_description: v.detail })
}

/**
 * The consent page loads Google's sign-in script, so it needs a CSP that names
 * Google's sign-in hosts — and nothing else. Our own inline script runs by a
 * per-response nonce. Referrer and opener policies are the ones Google's
 * button requires (no-referrer and same-origin break it).
 */
function renderConsent(ctx: Ctx, grant: Grant, status = 200, error?: string): void {
  const consentToken = signConsentToken(grant)
  const scriptNonce = randomBytes(16).toString("base64")
  html(
    ctx.res,
    status,
    consentPage({
      clientName: grant.clientName,
      redirectUri: grant.redirectUri,
      scopes: grant.scopes,
      scopeDescriptions: SCOPE_DESCRIPTIONS,
      googleClientId: GOOGLE_CLIENT_ID,
      googleNonce: googleNonceFor(consentToken),
      scriptNonce,
      error,
      // Everything validateGrant reads is echoed back: the POST re-validates
      // from scratch and remembers nothing about the GET.
      hiddenFields: {
        response_type: "code",
        client_id: grant.clientId,
        redirect_uri: grant.redirectUri,
        code_challenge: grant.codeChallenge,
        code_challenge_method: "S256",
        scope: serializeScopes(grant.scopes),
        state: grant.state ?? "",
        resource: grant.resource ?? "",
        consent_token: consentToken,
      },
    }),
    {
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${scriptNonce}' https://accounts.google.com/gsi/client`,
        "frame-src https://accounts.google.com/gsi/",
        "connect-src https://accounts.google.com/gsi/",
        "style-src 'unsafe-inline' https://accounts.google.com/gsi/style",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join("; "),
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    }
  )
}

// ── Routes ─────────────────────────────────────────────────

export function registerOAuthRoutes(deps: Deps, router: Router): void {
  const { store } = deps

  // Both discovery documents come from the same constants on exact paths, so
  // they cannot disagree by a trailing slash (a generic, log-less failure).
  const protectedResource = () => ({
    resource: RESOURCE_URL,
    authorization_servers: [ISSUER],
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Yearly",
  })

  const authorizationServer = () => ({
    issuer: ISSUER,
    // May be a different origin (the tailnet-only :8443) from the issuer. That
    // is legal, and it is why a grant cannot be approved from the open internet.
    authorization_endpoint: AUTHORIZATION_ENDPOINT,
    token_endpoint: TOKEN_ENDPOINT,
    registration_endpoint: REGISTRATION_ENDPOINT,
    revocation_endpoint: REVOCATION_ENDPOINT,
    // offline_access must be listed, or no refresh token is ever requested.
    scopes_supported: SUPPORTED_SCOPES,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    // S256 must be advertised, or the client sends no PKCE challenge at all.
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
  })

  const serveDoc = (build: () => unknown) => (ctx: Ctx) =>
    json(ctx.res, 200, build(), { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" })

  router.add("GET", "/.well-known/oauth-protected-resource", serveDoc(protectedResource))
  router.add("GET", "/.well-known/oauth-protected-resource/mcp", serveDoc(protectedResource))
  router.add("GET", "/.well-known/oauth-authorization-server", serveDoc(authorizationServer))
  router.add("GET", "/.well-known/oauth-authorization-server/mcp", serveDoc(authorizationServer))

  // ── Dynamic client registration (RFC 7591) ───────────────
  // Open by design: a registration grants nothing until an allowlisted person
  // signs in on the consent screen.
  router.add("POST", "/register", async (ctx) => {
    const limit = rateLimit(LIMITS.register, "register", ctx.clientIp)
    if (!limit.ok) {
      return json(ctx.res, 429, { error: "temporarily_unavailable" }, { ...CORS, "Retry-After": String(limit.resetInSeconds) })
    }

    let body: Record<string, unknown>
    try {
      body = JSON.parse((await readBody(ctx.req, 32 * 1024)).toString("utf8")) as Record<string, unknown>
    } catch (err) {
      if (err instanceof BodyTooLarge) return oauthError(ctx, "invalid_client_metadata", "Body too large.")
      return oauthError(ctx, "invalid_client_metadata", "Body must be JSON.")
    }

    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string").slice(0, 5)
      : []
    if (redirectUris.length === 0) return oauthError(ctx, "invalid_client_metadata", "redirect_uris is required.")

    const rejected = redirectUris.filter((u) => !isAllowedRedirectUri(u))
    if (rejected.length > 0) {
      logger.warn("mcp_register_rejected_redirect", { rejected, ip: ctx.clientIp })
      return json(
        ctx.res,
        400,
        {
          error: "invalid_redirect_uri",
          error_description:
            "That redirect_uri is not on this server's allowlist. Accepted: " +
            Array.from(ALLOWED_REDIRECT_URIS).join(", ") +
            (ALLOW_LOOPBACK_REDIRECT ? ", plus http://127.0.0.1:<port>/..." : "") +
            ". Rejected: " +
            rejected.join(", "),
        },
        { ...CORS, ...NO_STORE }
      )
    }

    const authMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none"
    if (authMethod !== "none") {
      return oauthError(
        ctx,
        "invalid_client_metadata",
        "Only public clients are supported (token_endpoint_auth_method must be 'none')."
      )
    }

    evictClientsOverCap(deps)

    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 120)
        : "Unnamed MCP client"
    const clientId = `mcp_${randomToken(18)}`
    const createdAt = Date.now()
    store
      .prepare(`INSERT INTO mcp_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)`)
      .run(clientId, clientName, JSON.stringify(redirectUris), createdAt)
    logger.info("mcp_client_registered", { clientId, clientName, redirectUris, ip: ctx.clientIp })

    json(
      ctx.res,
      201,
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(createdAt / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      { ...CORS, ...NO_STORE }
    )
  })

  // ── Authorization + consent ──────────────────────────────

  router.add("GET", "/authorize", (ctx) => {
    const result = validateGrant(deps, ctx.url.searchParams)
    if (!result.ok) return respondInvalid(ctx, result)
    renderConsent(ctx, result.grant)
  })

  router.add("POST", "/authorize", async (ctx) => {
    let params: URLSearchParams
    try {
      params = parseForm(await readBody(ctx.req, 64 * 1024), String(ctx.req.headers["content-type"] ?? ""))
    } catch {
      return html(ctx.res, 400, errorPage("Invalid request", "The form could not be read."))
    }

    // Full re-validation: the form came from a browser and is not evidence.
    const result = validateGrant(deps, params)
    if (!result.ok) return respondInvalid(ctx, result)
    const grant = result.grant

    const consentToken = params.get("consent_token") ?? ""
    if (!verifyConsentToken(consentToken, grant)) {
      logger.warn("mcp_consent_token_invalid", { clientId: grant.clientId, ip: ctx.clientIp })
      return html(
        ctx.res,
        400,
        errorPage(
          "Request expired",
          "This form is no longer valid — it expired, or its details were altered. Start again from the client."
        )
      )
    }

    if (params.get("decision") !== "allow") {
      logger.info("mcp_consent_denied", { clientId: grant.clientId })
      return redirectBack(ctx, grant.redirectUri, grant.state, {
        error: "access_denied",
        error_description: "The user declined.",
      })
    }

    const limit = rateLimit(LIMITS.authorize, "authorize", ctx.clientIp)
    if (!limit.ok) {
      return html(ctx.res, 429, errorPage("Too many attempts", `Wait ${limit.resetInSeconds} seconds and try again.`))
    }

    const credential = params.get("google_credential") ?? ""
    const identity = credential ? await deps.verifyGoogle(credential, googleNonceFor(consentToken)) : null
    // One message for "Google said no" and "not allowlisted", so the page is
    // not an oracle for which addresses are on the list.
    const refuse = (reason: string, email?: string) => {
      logger.warn("mcp_authorize_denied", { reason, email, ip: ctx.clientIp })
      renderConsent(ctx, grant, 401, "That Google account is not allowed to connect to this planner.")
    }
    if (!identity) return refuse("google_rejected")
    if (!ALLOWED_EMAILS.has(identity.email)) return refuse("not_allowlisted", identity.email)

    // The app's database is read-only here, so the connector cannot create an
    // account; the person must have signed in to Yearly itself at least once.
    // Safe to say plainly: this branch is reached only by an allowlisted,
    // Google-verified account, i.e. the person themselves.
    const user = appUserByGoogleId(deps.appDb(), identity.sub)
    if (!user) {
      logger.warn("mcp_authorize_denied", { reason: "no_app_account", email: identity.email })
      return renderConsent(
        ctx,
        grant,
        403,
        "Open Yearly and sign in with this Google account once, then try connecting again."
      )
    }

    const code = randomToken(32)
    const now = Date.now()
    store
      .prepare(
        `INSERT INTO mcp_auth_codes (code_hash, client_id, user_id, google_sub, redirect_uri, code_challenge,
                                     scopes, resource, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sha256(code),
        grant.clientDbId,
        user.id,
        identity.sub,
        grant.redirectUri,
        grant.codeChallenge,
        serializeScopes(grant.scopes),
        grant.resource ?? RESOURCE_URL,
        now + AUTH_CODE_TTL_MS,
        now
      )
    store.prepare(`UPDATE mcp_clients SET last_used_at = ? WHERE id = ?`).run(now, grant.clientDbId)

    logger.info("mcp_consent_granted", { userId: user.id, clientId: grant.clientId, scopes: grant.scopes })
    redirectBack(ctx, grant.redirectUri, grant.state, { code })
  })

  // ── Token ────────────────────────────────────────────────

  router.add("POST", "/token", async (ctx) => {
    const limit = rateLimit(LIMITS.token, "token", ctx.clientIp)
    if (!limit.ok) {
      return json(ctx.res, 429, { error: "slow_down" }, { ...CORS, ...NO_STORE, "Retry-After": String(limit.resetInSeconds) })
    }
    let params: URLSearchParams
    try {
      params = parseForm(await readBody(ctx.req, 64 * 1024), String(ctx.req.headers["content-type"] ?? ""))
    } catch {
      return oauthError(ctx, "invalid_request", "Body could not be parsed.")
    }
    const grantType = params.get("grant_type")
    if (grantType === "authorization_code") return exchangeCode(deps, ctx, params)
    if (grantType === "refresh_token") return exchangeRefresh(deps, ctx, params)
    return oauthError(ctx, "unsupported_grant_type", "Supported: authorization_code, refresh_token.")
  })

  // ── Revocation (RFC 7009) ────────────────────────────────
  // Always 200, even for an unknown token: it must not be an oracle for
  // whether a string is a live token. The operator's own revocation path is
  // scripts/mcp-tokens.mjs, which does not need the token in hand.
  router.add("POST", "/revoke", async (ctx) => {
    const limit = rateLimit(LIMITS.token, "revoke", ctx.clientIp)
    if (!limit.ok) return send(ctx.res, 200, null, CORS)
    let params: URLSearchParams
    try {
      params = parseForm(await readBody(ctx.req, 16 * 1024), String(ctx.req.headers["content-type"] ?? ""))
    } catch {
      return send(ctx.res, 200, null, CORS)
    }
    const token = params.get("token")
    if (!token) return send(ctx.res, 200, null, CORS)

    const now = Date.now()
    const byRefresh = store
      .prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE refresh_token_hash = ? AND revoked_at IS NULL`)
      .run(now, sha256(token))
    if (byRefresh.changes > 0) {
      logger.info("mcp_token_revoked", { via: "rfc7009", by: "refresh_token" })
    } else {
      // An access token is matched by the jti in its payload, read without
      // verifying the signature: this only ever sets revoked_at, so the worst a
      // forged jti can do is revoke a token whose id the caller already knew.
      const jti = unverifiedJti(token)
      if (jti) {
        const byJti = store.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL`).run(now, jti)
        if (byJti.changes > 0) logger.info("mcp_token_revoked", { jti, via: "rfc7009" })
      }
    }
    send(ctx.res, 200, null, CORS)
  })
}

// ──────────────────────────────────────────────────────────

interface CodeRow {
  id: number
  client_id: number
  client_public_id: string
  client_name: string
  user_id: number
  google_sub: string
  redirect_uri: string
  code_challenge: string
  scopes: string
  expires_at: number
  consumed_at: number | null
}

async function exchangeCode(deps: Deps, ctx: Ctx, params: URLSearchParams): Promise<void> {
  const { store } = deps
  const code = params.get("code")
  const redirectUri = params.get("redirect_uri")
  const clientId = params.get("client_id")
  const codeVerifier = params.get("code_verifier")
  if (!code || !redirectUri || !clientId || !codeVerifier) {
    return oauthError(ctx, "invalid_request", "code, redirect_uri, client_id and code_verifier are all required.")
  }
  // RFC 7636: 43-128 characters. A short verifier is brute-forceable.
  if (codeVerifier.length < 43 || codeVerifier.length > 128) {
    return oauthError(ctx, "invalid_grant", "code_verifier must be 43-128 characters.")
  }

  const record = store
    .prepare(
      `SELECT a.*, c.client_id AS client_public_id, c.client_name
       FROM mcp_auth_codes a JOIN mcp_clients c ON c.id = a.client_id
       WHERE a.code_hash = ?`
    )
    .get(sha256(code)) as CodeRow | undefined
  if (!record) return oauthError(ctx, "invalid_grant", "Unknown or already-used code.")

  // OAuth 2.1 §4.1.3: a code presented twice has leaked. Revoke everything
  // issued from that grant rather than just refusing this exchange.
  if (record.consumed_at) {
    logger.error("mcp_auth_code_replayed", { clientId: record.client_public_id, userId: record.user_id })
    store
      .prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL`)
      .run(Date.now(), record.user_id, record.client_id)
    return oauthError(ctx, "invalid_grant", "This code has already been used. Every token from that grant has been revoked.")
  }
  if (record.expires_at <= Date.now()) return oauthError(ctx, "invalid_grant", "The code has expired. Start the flow again.")
  if (record.client_public_id !== clientId) return oauthError(ctx, "invalid_grant", "The code was issued to a different client.")
  if (record.redirect_uri !== redirectUri) {
    return oauthError(ctx, "invalid_grant", "redirect_uri does not match the one in the grant.")
  }

  const computed = createHash("sha256").update(codeVerifier).digest("base64url")
  if (!constantTimeEqual(computed, record.code_challenge)) return oauthError(ctx, "invalid_grant", "PKCE verification failed.")

  // The conditional UPDATE is the single-use guarantee: of two simultaneous
  // exchanges, exactly one changes a row.
  const consumed = store
    .prepare(`UPDATE mcp_auth_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL`)
    .run(Date.now(), record.id)
  if (consumed.changes === 0) return oauthError(ctx, "invalid_grant", "Unknown or already-used code.")

  const issued = await issueToken(store, {
    userId: record.user_id,
    googleSub: record.google_sub,
    clientDbId: record.client_id,
    name: record.client_name,
    scopes: record.scopes.split(" ").filter(Boolean),
  })
  logger.info("mcp_token_issued", {
    userId: record.user_id,
    clientId: record.client_public_id,
    jti: issued.jti,
    grant: "authorization_code",
  })
  respondWithTokens(ctx, issued)
}

async function exchangeRefresh(deps: Deps, ctx: Ctx, params: URLSearchParams): Promise<void> {
  const refreshToken = params.get("refresh_token")
  if (!refreshToken) return oauthError(ctx, "invalid_request", "refresh_token is required.")
  const issued = await rotateRefreshToken(deps, refreshToken, params.get("client_id"))
  // invalid_grant, not invalid_request: only the former tells a client to
  // start a fresh authorization rather than retry. One message for every cause.
  if (!issued) return oauthError(ctx, "invalid_grant", "The refresh token is not valid.")
  logger.info("mcp_token_issued", { jti: issued.jti, grant: "refresh_token" })
  respondWithTokens(ctx, issued)
}

function respondWithTokens(ctx: Ctx, issued: Awaited<ReturnType<typeof issueToken>>): void {
  json(
    ctx.res,
    200,
    {
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_in: issued.expiresIn,
      ...(issued.refreshToken ? { refresh_token: issued.refreshToken } : {}),
      scope: serializeScopes(issued.scopes),
    },
    { ...CORS, ...NO_STORE }
  )
}

function unverifiedJti(token: string): string | null {
  const parts = token.split(".")
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    return typeof payload?.jti === "string" ? payload.jti : null
  } catch {
    return null
  }
}

/**
 * The DCR row cap, LRU-evicted, idle clients first. Tokens survive their
 * client's eviction (ON DELETE SET NULL) on purpose: otherwise fifty POSTs to
 * /register could disconnect a working connector.
 */
function evictClientsOverCap(deps: Deps): void {
  const { store } = deps
  const total = (store.prepare(`SELECT COUNT(*) AS n FROM mcp_clients`).get() as { n: number }).n
  const excess = total - (MAX_REGISTERED_CLIENTS - 1)
  if (excess <= 0) return
  const doomed = store
    .prepare(
      `SELECT c.id, c.client_id,
              (SELECT COUNT(*) FROM mcp_tokens t WHERE t.client_id = c.id AND t.revoked_at IS NULL) AS live
       FROM mcp_clients c
       ORDER BY live > 0, COALESCE(c.last_used_at, c.created_at), c.created_at
       LIMIT ?`
    )
    .all(excess) as { id: number; client_id: string }[]
  const del = store.prepare(`DELETE FROM mcp_clients WHERE id = ?`)
  store.transaction(() => doomed.forEach((c) => del.run(c.id)))()
  logger.info("mcp_clients_evicted", { count: doomed.length, clientIds: doomed.map((c) => c.client_id) })
}

import type { IncomingMessage, ServerResponse } from "node:http"
import {
  ALLOWED_EMAILS,
  AUTHORIZE_ON_PUBLIC,
  GIT_SHA,
  INTERNAL_ALLOWED_HOSTS,
  PUBLIC_ENABLED,
  PUBLIC_ORIGIN,
  RESOURCE_URL,
  VERSION,
} from "./config.js"
import type { Deps } from "./deps.js"
import {
  BodyTooLarge,
  Router,
  checkHost,
  checkOrigin,
  checkProtocolVersion,
  clientIpOf,
  forwardedHostOf,
  json,
  readBody,
  rpcError,
  send,
  type Ctx,
} from "./http.js"
import { logger } from "./logger.js"
import { handleMcpRequest } from "./mcp.js"
import { registerOAuthRoutes } from "./oauth.js"
import { LIMITS, rateLimit } from "./ratelimit.js"
import { verifyServiceToken } from "./service-tokens.js"
import { verifyAccessToken, type VerifyResult } from "./tokens.js"

// ──────────────────────────────────────────────────────────
// Routes, all exact paths, no catch-all.
//
// Which listener a request arrived on decides what it may reach:
//   public   the funnelled :443 socket — everything except /authorize
//            (and /authorize too while MCP_AUTHORIZE_ORIGIN is unset)
//   private  the tailnet-only :8443 socket — /authorize and /healthz only
//   internal the homelab socket (MCP_INTERNAL_LISTEN) — /mcp and /healthz,
//            service tokens only, for an MCP gateway
//   all      a single TCP listener, local development only
//
// The listener also decides which credential is accepted, and that is the
// whole token split: `internal` verifies service tokens and nothing else (a JWT
// is not one, so it is refused as malformed); every other surface verifies
// OAuth JWTs and never calls verifyServiceToken.
// ──────────────────────────────────────────────────────────

export type Surface = "public" | "private" | "internal" | "all"

const PRIVATE_PATHS = new Set(["/authorize", "/healthz"])
const INTERNAL_PATHS = new Set(["/mcp", "/healthz"])

function servesPath(surface: Surface, path: string): boolean {
  if (surface === "private") return PRIVATE_PATHS.has(path)
  if (surface === "internal") return INTERNAL_PATHS.has(path)
  if (surface === "public" && path === "/authorize") return AUTHORIZE_ON_PUBLIC
  return true
}

/**
 * The 401 that STARTS the OAuth flow: without resource_metadata a client cannot
 * discover the server. The internal listener has no OAuth flow to start, so its
 * 401 points nowhere.
 */
function unauthorized(res: ServerResponse, detail: string, surface: Surface): void {
  const challenge =
    surface === "internal" || !PUBLIC_ENABLED
      ? `Bearer realm="yearly-internal", error="invalid_token", error_description="${detail}"`
      : `Bearer realm="yearly", error="invalid_token", error_description="${detail}", ` +
        `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource"`
  json(
    res,
    401,
    { error: "invalid_token", error_description: detail },
    { "Cache-Control": "no-store", "WWW-Authenticate": challenge }
  )
}

/**
 * The internal listener's authority check. Nothing proxies it but a byte pipe,
 * so the plain `Host` header is what the caller sent, and it must name this
 * listener (INTERNAL_ALLOWED_HOSTS). X-Forwarded-* is ignored here: nothing on
 * this path sets one, so any value is the caller's own claim.
 */
function checkInternalHost(ctx: Ctx): boolean {
  const host = (ctx.req.headers.host ?? "").toLowerCase()
  if (INTERNAL_ALLOWED_HOSTS.has(host)) return true
  logger.warn("mcp_host_rejected", {
    surface: "internal",
    received: host,
    expected: Array.from(INTERNAL_ALLOWED_HOSTS),
    path: ctx.url.pathname,
  })
  rpcError(ctx.res, 421, -32000, "This server does not serve that hostname.")
  return false
}

export function createRequestListener(deps: Deps, surface: Surface = "all") {
  const router = new Router()
  const verify = (bearer: string): Promise<VerifyResult> | VerifyResult =>
    surface === "internal"
      ? verifyServiceToken(deps.store, deps.appDb, ALLOWED_EMAILS, bearer)
      : verifyAccessToken(deps, bearer)

  // The deploy check polls for the commit it just shipped, not for a 200.
  router.add("GET", "/healthz", (ctx) => {
    json(ctx.res, 200, { status: "ok", service: "yearly-mcp", version: VERSION, commit: GIT_SHA, resource: RESOURCE_URL || null })
  })

  router.add("POST", "/mcp", async (ctx) => {
    if (!checkProtocolVersion(ctx).ok) return

    const authz = ctx.req.headers.authorization
    const bearer = typeof authz === "string" && /^bearer /i.test(authz) ? authz.slice(7).trim() : null
    if (!bearer) return unauthorized(ctx.res, "A bearer token is required.", surface)

    // Refused at the door: nothing is parsed and no tool runs without a token.
    const verified = await verify(bearer)
    if (!verified.ok) {
      logger.warn("mcp_auth_failed", { surface, reason: verified.reason, ip: ctx.clientIp })
      // One shape for every failure, so "revoked" vs "unknown" leaks nothing.
      return unauthorized(
        ctx.res,
        verified.reason === "expired" ? "The access token has expired." : "The access token is not valid.",
        surface
      )
    }
    const auth = verified.auth

    const perToken = rateLimit(LIMITS.tool, auth.jti, ctx.clientIp)
    const perAccount = rateLimit(LIMITS.account, String(auth.userId), ctx.clientIp)
    if (!perToken.ok || !perAccount.ok) {
      logger.warn("mcp_rate_limited", { jti: auth.jti, userId: auth.userId })
      return rpcError(ctx.res, 429, -32000, "Rate limit exceeded.", {
        "Retry-After": String(Math.max(perToken.resetInSeconds, perAccount.resetInSeconds)),
      })
    }

    let parsed: unknown
    try {
      const body = await readBody(ctx.req)
      parsed = body.length === 0 ? undefined : JSON.parse(body.toString("utf8"))
    } catch (err) {
      if (err instanceof BodyTooLarge) return rpcError(ctx.res, 413, -32600, "Request body too large.")
      return rpcError(ctx.res, 400, -32700, "Invalid JSON.")
    }

    await handleMcpRequest(deps, ctx, auth, parsed)
  })

  // The OAuth endpoints exist only where a browser or Claude's cloud can reach
  // them, and only when the public side is configured at all.
  if (surface !== "internal" && PUBLIC_ENABLED) registerOAuthRoutes(deps, router)

  return async function listener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Over a unix socket the request line carries no real authority; this base
    // is only for parsing path and query. The authority check is checkHost().
    const url = new URL(req.url ?? "/", "http://mcp.invalid")
    const ctx: Ctx = {
      req,
      res,
      url,
      method: (req.method ?? "GET").toUpperCase(),
      // On the internal socket the peer is the proxy and every forwarded header
      // is the caller's own claim, so none is read.
      clientIp: surface === "internal" ? "internal" : clientIpOf(req),
      forwardedHost: surface === "internal" ? null : forwardedHostOf(req),
    }

    try {
      if (surface === "internal") {
        if (!checkInternalHost(ctx)) return
      } else if (!checkHost(ctx).ok) return
      if (!checkOrigin(ctx).ok) return

      // No browser has any business on the internal listener, so no preflight.
      if (ctx.method === "OPTIONS" && surface !== "internal") {
        // Everything public here is CORS-open by design: the documents carry no
        // secrets and the token endpoint authenticates with PKCE, not a cookie.
        return send(res, 204, null, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version, Mcp-Session-Id",
          "Access-Control-Max-Age": "86400",
        })
      }

      const matched = servesPath(surface, url.pathname) ? router.match(ctx.method, url.pathname) : null
      if (matched === null) return rpcError(res, 404, -32601, `No such endpoint: ${url.pathname}`)
      if ("allow" in matched) {
        // GET/DELETE /mcp land here: stateless, so no SSE stream and no session.
        return rpcError(res, 405, -32000, `Method not allowed. Try: ${matched.allow.join(", ")}`, {
          Allow: matched.allow.join(", "),
        })
      }
      await matched.handler(ctx)
    } catch (err) {
      logger.error("mcp_request_failed", {
        path: url.pathname,
        method: ctx.method,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
      if (!res.writableEnded) rpcError(res, 500, -32603, "Internal error.")
    }
  }
}

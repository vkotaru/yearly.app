import type { IncomingMessage, ServerResponse } from "node:http"
import { AUTHORIZE_ON_PUBLIC, GIT_SHA, PUBLIC_ORIGIN, RESOURCE_URL, VERSION } from "./config.js"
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
import { verifyAccessToken } from "./tokens.js"

// ──────────────────────────────────────────────────────────
// Routes, all exact paths, no catch-all.
//
// Which listener a request arrived on decides what it may reach:
//   public   the funnelled :443 socket — everything except /authorize
//            (and /authorize too while MCP_AUTHORIZE_ORIGIN is unset)
//   private  the tailnet-only :8443 socket — /authorize and /healthz only
//   all      a single TCP listener, local development only
// ──────────────────────────────────────────────────────────

export type Surface = "public" | "private" | "all"

const PRIVATE_PATHS = new Set(["/authorize", "/healthz"])

function servesPath(surface: Surface, path: string): boolean {
  if (surface === "private") return PRIVATE_PATHS.has(path)
  if (surface === "public" && path === "/authorize") return AUTHORIZE_ON_PUBLIC
  return true
}

/** The 401 that STARTS the OAuth flow: without resource_metadata a client cannot discover the server. */
function unauthorized(res: ServerResponse, detail: string): void {
  json(
    res,
    401,
    { error: "invalid_token", error_description: detail },
    {
      "Cache-Control": "no-store",
      "WWW-Authenticate":
        `Bearer realm="yearly", error="invalid_token", error_description="${detail}", ` +
        `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource"`,
    }
  )
}

export function createRequestListener(deps: Deps, surface: Surface = "all") {
  const router = new Router()

  // The deploy check polls for the commit it just shipped, not for a 200.
  router.add("GET", "/healthz", (ctx) => {
    json(ctx.res, 200, { status: "ok", service: "yearly-mcp", version: VERSION, commit: GIT_SHA, resource: RESOURCE_URL })
  })

  router.add("POST", "/mcp", async (ctx) => {
    if (!checkProtocolVersion(ctx).ok) return

    const authz = ctx.req.headers.authorization
    const bearer = typeof authz === "string" && /^bearer /i.test(authz) ? authz.slice(7).trim() : null
    if (!bearer) return unauthorized(ctx.res, "A bearer token is required.")

    // Refused at the door: nothing is parsed and no tool runs without a token.
    const verified = await verifyAccessToken(deps, bearer)
    if (!verified.ok) {
      logger.warn("mcp_auth_failed", { reason: verified.reason, ip: ctx.clientIp })
      // One shape for every failure, so "revoked" vs "unknown" leaks nothing.
      return unauthorized(
        ctx.res,
        verified.reason === "expired" ? "The access token has expired." : "The access token is not valid."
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

  registerOAuthRoutes(deps, router)

  return async function listener(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Over a unix socket the request line carries no real authority; this base
    // is only for parsing path and query. The authority check is checkHost().
    const url = new URL(req.url ?? "/", "http://mcp.invalid")
    const ctx: Ctx = {
      req,
      res,
      url,
      method: (req.method ?? "GET").toUpperCase(),
      clientIp: clientIpOf(req),
      forwardedHost: forwardedHostOf(req),
    }

    try {
      if (!checkHost(ctx).ok) return
      if (!checkOrigin(ctx).ok) return

      if (ctx.method === "OPTIONS") {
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

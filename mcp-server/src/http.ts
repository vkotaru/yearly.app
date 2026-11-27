import type { IncomingMessage, ServerResponse } from "node:http"
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js"
import { ALLOWED_HOSTS, ALLOWED_ORIGINS, TRUST_PROXY_HEADERS } from "./config.js"
import { logger } from "./logger.js"

// ──────────────────────────────────────────────────────────
// A router of about eighty lines, and the two header checks the MCP spec
// requires. No web framework: the whole point of the dependency split (§3) is
// that the one process facing the internet contains as little parsing of
// untrusted bytes as it can get away with, and Express arrives with a body
// parser, a cookie parser and a route matcher we would use none of.
//
// EVERY ROUTE IS AN EXACT PATH. §6's trap is that `Mount("/")` matches
// everything, so every real route has to be listed before it — here there is no
// catch-all to be listed before. An unmatched path is a 404, full stop, and the
// two discovery documents are ordinary routes served from one module so they
// cannot drift apart (§9.6).
// ──────────────────────────────────────────────────────────

export interface Ctx {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  method: string
  /** Best available client address. See the note on proxy headers below. */
  clientIp: string
  /** X-Forwarded-Host as set by Tailscale Serve, or null when direct. */
  forwardedHost: string | null
}

export type Handler = (ctx: Ctx) => Promise<void> | void

interface Route {
  methods: Set<string>
  path: string
  handler: Handler
}

export class Router {
  private routes: Route[] = []
  /** Paths that exist, so an unsupported method can answer 405 and not 404. */
  private known = new Map<string, Set<string>>()

  add(methods: string | string[], path: string, handler: Handler): this {
    const list = (Array.isArray(methods) ? methods : [methods]).map((m) => m.toUpperCase())
    this.routes.push({ methods: new Set(list), path, handler })
    const allowed = this.known.get(path) ?? new Set<string>()
    list.forEach((m) => allowed.add(m))
    this.known.set(path, allowed)
    return this
  }

  match(method: string, path: string): { handler: Handler } | { allow: string[] } | null {
    for (const route of this.routes) {
      if (route.path !== path) continue
      if (route.methods.has(method)) return { handler: route.handler }
    }
    const allowed = this.known.get(path)
    if (allowed) return { allow: Array.from(allowed).sort() }
    return null
  }
}

// ── Responses ──────────────────────────────────────────────

export const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const

export function send(
  res: ServerResponse,
  status: number,
  body: string | Buffer | null,
  headers: Record<string, string> = {}
): void {
  if (res.writableEnded) return
  res.writeHead(status, headers)
  if (body === null) res.end()
  else res.end(body)
}

export function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  send(res, status, JSON.stringify(body), {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  })
}

export function html(
  res: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {}
): void {
  send(res, status, body, {
    "Content-Type": "text/html; charset=utf-8",
    // A consent screen must never be cached or framed.
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'",
    // NOT no-referrer: under that policy the browser serializes the Origin of
    // the consent form's own POST as "null", and checkOrigin refuses it.
    // same-origin keeps the real Origin for that POST and still sends nothing
    // to claude.ai on the redirect back.
    "Referrer-Policy": "same-origin",
    ...headers,
  })
}

/** A JSON-RPC error envelope, for the HTTP-layer refusals the SDK never sees. */
export function rpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {}
): void {
  json(res, status, { jsonrpc: "2.0", id: null, error: { code, message } }, { ...NO_STORE, ...headers })
}

// ── Bodies ─────────────────────────────────────────────────

export class BodyTooLarge extends Error {}

/** Read a request body with a hard cap. Nothing here parses megabytes. */
export function readBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new BodyTooLarge(`body exceeds ${maxBytes} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

/** RFC 6749 wants form-encoded; several MCP clients send JSON. Accept both. */
export function parseForm(body: Buffer, contentType: string): URLSearchParams {
  if (contentType.toLowerCase().includes("application/json")) {
    const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") params.set(k, v)
    }
    return params
  }
  return new URLSearchParams(body.toString("utf8"))
}

// ── The two header checks ──────────────────────────────────

function firstHeader(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name]
  if (raw === undefined) return null
  const value = Array.isArray(raw) ? raw[0] : raw
  return value.split(",")[0]?.trim() || null
}

/**
 * §11.5 — whether Funnel forwards a real client IP is UNVERIFIED. If it does
 * not, every IP-keyed limiter degrades to one global bucket with no error,
 * which is why the login limiter must also key on the identifier
 * (see ratelimit.ts).
 *
 * §9.5 — over a unix socket `req.socket.remoteAddress` is undefined, so any
 * proxy-header handling gated on the peer address is skipped silently. This is
 * not gated on it: only a process with filesystem access to the socket can
 * connect at all, which is tighter than a numeric allowlist. Over TCP the
 * headers are trusted only from loopback.
 */
export function clientIpOf(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? ""
  const loopback = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1"
  if (TRUST_PROXY_HEADERS || loopback) {
    // The LAST hop, not the first: a proxy appends the peer address, so the
    // first entry is whatever the client chose to claim.
    const xff = req.headers["x-forwarded-for"]
    const value = Array.isArray(xff) ? xff[0] : xff
    if (value) {
      const hops = value.split(",").map((h) => h.trim()).filter(Boolean)
      if (hops.length > 0) return hops[hops.length - 1]
    }
    const real = firstHeader(req, "x-real-ip")
    if (real) return real
  }
  return peer || "unknown"
}

export function forwardedHostOf(req: IncomingMessage): string | null {
  // Serve OVERWRITES X-Forwarded-Host rather than appending, so a client cannot
  // forge one. `Host` is useless here: over a unix socket Serve rewrites it to
  // the proxy target's host, always `localhost` (§9.4).
  return firstHeader(req, "x-forwarded-host")
}

export type HeaderGuardResult = { ok: true } | { ok: false }

/**
 * DNS-rebinding protection, done HERE rather than in the SDK transport.
 *
 * The SDK's own `allowedHosts` check reads the `Host` header, which behind a
 * unix-socket Serve backend is always `localhost` — the check would pass for
 * every request and protect nothing (§9.4). Passing it `["localhost"]` to make
 * the error go away is the same thing as deleting it.
 */
export function checkHost(ctx: Ctx): HeaderGuardResult {
  // No forwarded header means nothing proxied this: local testing or the
  // healthcheck inside the container, neither of which is internet-reachable.
  if (!ctx.forwardedHost) return { ok: true }
  if (ALLOWED_HOSTS.has(ctx.forwardedHost.toLowerCase())) return { ok: true }

  // §11.3: log received-vs-expected, because the client shows a generic
  // transport error and the hostname appears only here.
  logger.warn("mcp_host_rejected", {
    received: ctx.forwardedHost,
    expected: Array.from(ALLOWED_HOSTS),
    path: ctx.url.pathname,
  })
  // 421 Misdirected Request: this server does not answer for that authority.
  // Note it is plain text to the client, not JSON-RPC.
  rpcError(ctx.res, 421, -32000, "This server does not serve that hostname.")
  return { ok: false }
}

/** Browser `Origin` check. Anthropic's cloud sends none, which is allowed. */
export function checkOrigin(ctx: Ctx): HeaderGuardResult {
  const origin = firstHeader(ctx.req, "origin")
  if (!origin) return { ok: true }
  if (ALLOWED_ORIGINS.has(origin.toLowerCase())) return { ok: true }
  logger.warn("mcp_origin_rejected", { received: origin, path: ctx.url.pathname })
  rpcError(ctx.res, 403, -32000, "Origin not allowed.")
  return { ok: false }
}

/**
 * MCP-Protocol-Version negotiation.
 *
 * The TS SDK answers an unsupported version with 400 and JSON-RPC `-32000`.
 * The recipe (and the reference Python implementation) specify `-32020` for a
 * header mismatch, and it is the documented contract for this server, so the
 * check is done here — before the transport — and normalised. Clients key off
 * the HTTP status; the code exists so a mismatch is distinguishable from every
 * other 400 in a log.
 *
 * The list is the SDK's own, not a copy. This check runs in front of the
 * transport, so it must accept exactly what the SDK will negotiate: a
 * hand-maintained list fell behind on an SDK upgrade (1.30 negotiates
 * 2025-11-25) and turned every request after a successful initialize into a
 * 400 — the session "connected" and then nothing worked.
 */

export function checkProtocolVersion(ctx: Ctx): HeaderGuardResult {
  const requested = firstHeader(ctx.req, "mcp-protocol-version")
  if (!requested) return { ok: true }
  if (SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return { ok: true }
  logger.warn("mcp_protocol_version_rejected", {
    received: requested,
    supported: SUPPORTED_PROTOCOL_VERSIONS,
  })
  rpcError(
    ctx.res,
    400,
    -32020,
    `Unsupported MCP-Protocol-Version: ${requested}. Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`
  )
  return { ok: false }
}

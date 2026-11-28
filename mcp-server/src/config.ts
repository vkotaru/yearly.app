// ──────────────────────────────────────────────────────────
// Every guard, evaluated once, at import. Fails closed with a readable reason.
//
// docker-compose.yml uses ${VAR:-} (never ${VAR:?}) for everything this service
// reads, because Compose interpolates the WHOLE file before starting anything:
// a required variable on the profiled-out connector would break `docker compose
// up` for the app on any machine that has not configured it. The flip side is
// that an unset secret arrives here as an empty string, so this is the only
// place that can name the missing variable — and refuse to start without it.
// ──────────────────────────────────────────────────────────

const problems: string[] = []

function required(name: string, hint: string): string {
  const value = (process.env[name] ?? "").trim()
  if (!value) problems.push(`${name} is not set. ${hint}`)
  return value
}

function optional(name: string, fallback = ""): string {
  return (process.env[name] ?? "").trim() || fallback
}

function bool(name: string, fallback = false): boolean {
  const raw = optional(name)
  if (!raw) return fallback
  return raw === "1" || raw.toLowerCase() === "true"
}

function list(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

const stripTrailingSlash = (value: string) => value.replace(/\/+$/, "")

/** Relaxes the https-only rule for local development. Never set in the image. */
export const DEV_MODE = bool("MCP_DEV_MODE")

// ── Origins ────────────────────────────────────────────────

/**
 * The Funnel'd origin Anthropic's cloud connects to, e.g.
 * https://yearly-mcp.<tailnet>.ts.net. OPTIONAL: empty turns the whole public
 * side off (no OAuth, no consent page, no public or private listener), and the
 * connector serves only the internal listener below. That is the shape when
 * an MCP gateway in front of several apps is what Claude talks to.
 */
const publicOriginRaw = optional("MCP_PUBLIC_ORIGIN")
export const PUBLIC_ENABLED = publicOriginRaw !== ""
export const PUBLIC_ORIGIN = stripTrailingSlash(publicOriginRaw)
if (publicOriginRaw && !/^https:\/\//.test(PUBLIC_ORIGIN) && !DEV_MODE) {
  problems.push("MCP_PUBLIC_ORIGIN must be https://. Claude's cloud will not fetch anything else.")
}

/**
 * Where the consent screen lives. Unset = the public origin, which is the
 * bring-up shape: prove the flow end to end on one port, then set this to the
 * tailnet-only :8443 origin and re-verify. It is a variable rather than a
 * constant because moving it is both the best hardening available and the
 * likeliest thing to break the connector for reasons no log shows.
 */
export const AUTHORIZE_ORIGIN = PUBLIC_ENABLED
  ? stripTrailingSlash(optional("MCP_AUTHORIZE_ORIGIN", PUBLIC_ORIGIN))
  : ""
export const AUTHORIZE_ON_PUBLIC = AUTHORIZE_ORIGIN === PUBLIC_ORIGIN

/** RFC 8707 resource. Must equal the URL typed into Claude, path included. */
export const RESOURCE_URL = PUBLIC_ENABLED ? `${PUBLIC_ORIGIN}/mcp` : ""
export const ISSUER = PUBLIC_ORIGIN
export const AUTHORIZATION_ENDPOINT = `${AUTHORIZE_ORIGIN}/authorize`
export const TOKEN_ENDPOINT = `${PUBLIC_ORIGIN}/token`
export const REGISTRATION_ENDPOINT = `${PUBLIC_ORIGIN}/register`
export const REVOCATION_ENDPOINT = `${PUBLIC_ORIGIN}/revoke`

// ── Secrets ────────────────────────────────────────────────

/** Signs OAuth access tokens; only the public side issues any. */
export const TOKEN_SECRET = PUBLIC_ENABLED
  ? required("MCP_TOKEN_SECRET", "Generate one with: openssl rand -base64 32")
  : ""
if (TOKEN_SECRET && TOKEN_SECRET.length < 32) {
  problems.push("MCP_TOKEN_SECRET must be at least 32 characters.")
}

// Compose names every variable this service gets and sets no env_file, so the
// app's secrets showing up here means the two configurations were re-joined.
// Refuse: the connector must never be able to mint an app session.
for (const appSecret of ["JWT_SECRET", "GOOGLE_CLIENT_SECRET"]) {
  if (process.env[appSecret]) {
    problems.push(
      `${appSecret} is present in the connector's environment. It belongs to the app only — ` +
        "remove it from the mcp service (and do not use env_file)."
    )
  }
}

// ── Who may approve a grant ────────────────────────────────

/**
 * The Google OAuth client ID the consent screen signs in with. The same public
 * ID as the app's VITE_GOOGLE_CLIENT_ID; the connector never needs the secret.
 */
export const GOOGLE_CLIENT_ID = PUBLIC_ENABLED
  ? required("MCP_GOOGLE_CLIENT_ID", "The app's Google OAuth client ID (the same value as VITE_GOOGLE_CLIENT_ID).")
  : ""

/**
 * Required, with no "unset means anyone" default: this list names who may hand
 * an agent a 30-day credential, and it is re-checked on every tool call — for
 * OAuth grants and service tokens alike.
 */
export const ALLOWED_EMAILS = new Set(
  list(
    required(
      "MCP_ALLOWED_EMAILS",
      "Comma-separated addresses allowed to approve access, e.g. you@gmail.com"
    )
  ).map((e) => e.toLowerCase())
)

// ── Databases ──────────────────────────────────────────────

/**
 * The app's SQLite file, mounted READ-ONLY. SQLite has no roles, so the mount
 * is the least-privilege control: a fully compromised connector cannot write a
 * single row of yearly data, because the kernel refuses the write.
 */
export const APP_DB_PATH = required(
  "MCP_APP_DB_PATH",
  "Path to the app's yearly.db as mounted (read-only) into this container."
)

/** The connector's own database: OAuth clients, codes, tokens and the audit log. */
export const STORE_PATH = required("MCP_STORE_PATH", "Where the connector keeps its OAuth state.")
if (APP_DB_PATH && STORE_PATH && APP_DB_PATH === STORE_PATH) {
  problems.push("MCP_STORE_PATH must not be the app's database.")
}

/** IANA zone used for "today" in tool defaults. Entry dates themselves carry no zone. */
export const TIMEZONE = optional("MCP_TIMEZONE", "UTC")
try {
  new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE })
} catch {
  problems.push(`MCP_TIMEZONE='${TIMEZONE}' is not a valid IANA time zone.`)
}

// ── Listeners ──────────────────────────────────────────────

/**
 * A unix socket by default, because a bind address cannot close a port behind
 * a Tailscale sidecar: in userspace mode netstack delivers every inbound
 * tailnet connection to 127.0.0.1, and in kernel mode a port on the tailnet IP
 * bypasses Serve. With nothing on TCP there is no port to find. host:port is
 * accepted for local development only.
 */
export const LISTEN = optional("MCP_LISTEN", "unix:/run/mcp/mcp.sock")
export const LISTEN_SOCKET = LISTEN.startsWith("unix:") ? LISTEN.slice("unix:".length) : null
export const LISTEN_HOST = LISTEN_SOCKET ? null : LISTEN.replace(/:\d+$/, "") || "127.0.0.1"
export const LISTEN_PORT = LISTEN_SOCKET ? null : Number(LISTEN.match(/:(\d+)$/)?.[1] ?? 0)
if (PUBLIC_ENABLED && !LISTEN_SOCKET && !(LISTEN_PORT && LISTEN_PORT > 0)) {
  problems.push(`MCP_LISTEN='${LISTEN}' is neither unix:/path.sock nor host:port.`)
}

/**
 * The tailnet-only :8443 listener (/authorize and /healthz). Serve strips a
 * handler's mount point and a unix-socket target cannot carry a path, so each
 * port is mounted at `/` on its own socket and the socket a request arrives on
 * is what says which port it came in on — a funnelled client controls its Host
 * header, not which socket Serve dials.
 */
export const PRIVATE_LISTEN_SOCKET = PUBLIC_ENABLED && LISTEN_SOCKET
  ? optional("MCP_PRIVATE_LISTEN", "unix:/run/mcp/private.sock").replace(/^unix:/, "") || null
  : null
if (LISTEN_SOCKET && PRIVATE_LISTEN_SOCKET === LISTEN_SOCKET) {
  problems.push("MCP_PRIVATE_LISTEN must be a different socket from MCP_LISTEN.")
}

/**
 * The INTERNAL listener: /mcp and /healthz only, service tokens only
 * (service-tokens.ts), for an MCP gateway. A unix socket that only the
 * `mcp-internal-proxy` sidecar in docker-compose.yml mounts; that sidecar sits
 * on the external `homelab` Docker network and nowhere else, so the connector
 * itself joins no network another project shares.
 *
 * Empty means no internal listener. Compose sets it by default.
 */
const internalListenRaw = optional("MCP_INTERNAL_LISTEN")
export const INTERNAL_LISTEN_SOCKET = internalListenRaw.startsWith("unix:")
  ? internalListenRaw.slice("unix:".length) || null
  : null
if (internalListenRaw && !INTERNAL_LISTEN_SOCKET) {
  problems.push(`MCP_INTERNAL_LISTEN='${internalListenRaw}' must be unix:/path.sock (a TCP port would be reachable by more than the proxy).`)
}
if (INTERNAL_LISTEN_SOCKET && PUBLIC_ENABLED && !LISTEN_SOCKET) {
  problems.push("MCP_INTERNAL_LISTEN needs MCP_LISTEN to be a unix socket too; over TCP there is one development listener.")
}
if (
  INTERNAL_LISTEN_SOCKET &&
  PUBLIC_ENABLED &&
  (INTERNAL_LISTEN_SOCKET === LISTEN_SOCKET || INTERNAL_LISTEN_SOCKET === PRIVATE_LISTEN_SOCKET)
) {
  problems.push("MCP_INTERNAL_LISTEN must be a different socket from MCP_LISTEN and MCP_PRIVATE_LISTEN.")
}
if (!PUBLIC_ENABLED && !INTERNAL_LISTEN_SOCKET) {
  problems.push(
    "Nothing to serve: set MCP_PUBLIC_ORIGIN (Claude connects directly) and/or MCP_INTERNAL_LISTEN (an MCP gateway)."
  )
}

/**
 * The `Host` values the internal listener answers to. Its own list, NOT
 * MCP_ALLOWED_HOSTS: those match the X-Forwarded-Host Tailscale Serve sets, and
 * the internal hostname must not become acceptable on the public surface.
 * Nothing rewrites Host on the internal path (the proxy is a byte pipe), so it
 * is what the caller dialled.
 */
export const INTERNAL_ALLOWED_HOSTS = new Set(
  list(optional("MCP_INTERNAL_ALLOWED_HOSTS") || "yearly-mcp:8790").map((h) => h.toLowerCase())
)

/**
 * Over a socket only Serve can connect, so its forwarded headers are trusted.
 * Over TCP (development) they are trusted only from loopback.
 */
export const TRUST_PROXY_HEADERS = LISTEN_SOCKET !== null

// ── Host / Origin allowlists ───────────────────────────────

function hostOf(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return ""
  }
}

/**
 * Matched against X-Forwarded-Host, not Host: for a unix-socket backend Serve
 * rewrites Host to `localhost`, so a Host allowlist would pass everything.
 * Serve overwrites X-Forwarded-Host rather than appending, so it can't be forged.
 */
export const ALLOWED_HOSTS = new Set(
  list(optional("MCP_ALLOWED_HOSTS") || [hostOf(PUBLIC_ORIGIN), hostOf(AUTHORIZE_ORIGIN)].join(","))
    .map((h) => h.toLowerCase())
    .filter(Boolean)
)

/** Only our own consent page POSTs from a browser. Claude's cloud sends no Origin. */
export const ALLOWED_ORIGINS = new Set(
  [PUBLIC_ORIGIN, AUTHORIZE_ORIGIN].map((o) => o.toLowerCase()).filter(Boolean)
)

// ── Redirect-URI allowlist ─────────────────────────────────

/** Exact https redirect URIs /register accepts. A stolen code is useless anywhere else. */
export const ALLOWED_REDIRECT_URIS = new Set(
  list(optional("MCP_ALLOWED_REDIRECT_URIS") || "https://claude.ai/api/mcp/auth_callback")
)

/** Also accept http://127.0.0.1:<any port>/… (RFC 8252 §7.3), for Claude Code. */
export const ALLOW_LOOPBACK_REDIRECT = bool("MCP_ALLOW_LOOPBACK_REDIRECT", true)

/** Registration is open, so the client table is capped and LRU-evicted. */
export const MAX_REGISTERED_CLIENTS = Number(optional("MCP_MAX_CLIENTS", "50")) || 50

// ── Build identity, for the deploy smoke test ──────────────

export const GIT_SHA = optional("GIT_SHA", "unknown")
export const VERSION = optional("MCP_VERSION", "0.1.0")

// ──────────────────────────────────────────────────────────

if (problems.length > 0) {
  process.stderr.write(
    "The MCP connector refuses to start. Fix these and redeploy:\n" +
      problems.map((p) => `  - ${p}`).join("\n") +
      "\n"
  )
  throw new Error("MCP connector configuration is invalid")
}

export const config = {
  PUBLIC_ENABLED,
  PUBLIC_ORIGIN,
  AUTHORIZE_ORIGIN,
  AUTHORIZE_ON_PUBLIC,
  RESOURCE_URL,
  AUTHORIZATION_ENDPOINT,
  LISTEN,
  PRIVATE_LISTEN_SOCKET,
  INTERNAL_LISTEN_SOCKET,
  ALLOWED_HOSTS,
  INTERNAL_ALLOWED_HOSTS,
  TIMEZONE,
  GIT_SHA,
} as const

// Entry point. config.js is imported first, so a misconfigured deploy dies here
// with a readable list instead of on the first request that needs the value.
import {
  APP_DB_PATH,
  INTERNAL_LISTEN_SOCKET,
  LISTEN,
  LISTEN_HOST,
  LISTEN_PORT,
  LISTEN_SOCKET,
  PRIVATE_LISTEN_SOCKET,
  PUBLIC_ENABLED,
  STORE_PATH,
  config,
} from "./config.js"
import { createServer } from "node:http"
import { chmodSync, mkdirSync, unlinkSync } from "node:fs"
import { dirname } from "node:path"
import { appDbOpener } from "./appdb.js"
import type { Deps } from "./deps.js"
import { verifyGoogleIdToken } from "./google.js"
import { logger } from "./logger.js"
import { createRequestListener, type Surface } from "./server.js"
import { openStore } from "./store.js"

const store = openStore(STORE_PATH)
const deps: Deps = { store, appDb: appDbOpener(APP_DB_PATH), verifyGoogle: verifyGoogleIdToken }

function makeServer(surface: Surface) {
  // The surface decides the credential: "internal" accepts service tokens only,
  // every other surface OAuth access tokens only (server.ts).
  const server = createServer(createRequestListener(deps, surface))
  // Headers and body must ARRIVE within these, so a slow client cannot pin a request.
  server.headersTimeout = 20_000
  server.requestTimeout = 30_000
  // The idle keep-alive must outlast the proxy's own: if Node closes an idle
  // pooled connection first, Tailscale Serve can pick it for the next POST,
  // does not retry, and the client sees a 502 for a request that never arrived.
  server.keepAliveTimeout = 125_000
  return server
}

function ready() {
  logger.info("mcp_listening", {
    public: PUBLIC_ENABLED ? LISTEN : null,
    privateListen: PRIVATE_LISTEN_SOCKET ? `unix:${PRIVATE_LISTEN_SOCKET}` : null,
    internalListen: INTERNAL_LISTEN_SOCKET ? `unix:${INTERNAL_LISTEN_SOCKET}` : null,
    resource: config.RESOURCE_URL || null,
    authorize: PUBLIC_ENABLED ? config.AUTHORIZATION_ENDPOINT : null,
    timezone: config.TIMEZONE,
    commit: config.GIT_SHA,
  })
}

function listenOnSocket(server: ReturnType<typeof createServer>, socketPath: string, done: () => void) {
  // On a volume mounted into both this container and the process that proxies
  // to it: sharing a network does not share a filesystem.
  mkdirSync(dirname(socketPath), { recursive: true })
  try {
    // A socket left behind by an unclean exit makes listen() fail with EADDRINUSE.
    unlinkSync(socketPath)
  } catch {
    /* not there: the normal case */
  }
  server.listen(socketPath, () => {
    // The proxy runs as another user. The directory (a volume shared by exactly
    // this container and its proxy) is the real boundary.
    chmodSync(socketPath, 0o666)
    done()
  })
}

const servers: ReturnType<typeof createServer>[] = []
const sockets: string[] = []
/** Start each socket in turn, then ready() once: the deploy check reads it as "serving". */
const pending: Array<[Surface, string]> = []

if (PUBLIC_ENABLED && LISTEN_SOCKET && PRIVATE_LISTEN_SOCKET) {
  pending.push(["public", LISTEN_SOCKET], ["private", PRIVATE_LISTEN_SOCKET])
} else if (PUBLIC_ENABLED) {
  // Local development: one TCP listener for everything public.
  const server = makeServer("all")
  servers.push(server)
  server.listen(LISTEN_PORT!, LISTEN_HOST!)
}
if (INTERNAL_LISTEN_SOCKET) pending.push(["internal", INTERNAL_LISTEN_SOCKET])

function next(): void {
  const item = pending.shift()
  if (!item) return ready()
  const [surface, socketPath] = item
  const server = makeServer(surface)
  servers.push(server)
  sockets.push(socketPath)
  listenOnSocket(server, socketPath, next)
}
next()

function shutdown(signal: string) {
  logger.info("mcp_shutting_down", { signal })
  for (const server of servers) server.close()
  for (const socketPath of sockets) {
    try {
      unlinkSync(socketPath)
    } catch {
      /* already gone */
    }
  }
  store.close()
  process.exit(0)
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))

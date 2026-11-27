// Entry point. config.js is imported first, so a misconfigured deploy dies here
// with a readable list instead of on the first request that needs the value.
import {
  APP_DB_PATH,
  LISTEN,
  LISTEN_HOST,
  LISTEN_PORT,
  LISTEN_SOCKET,
  PRIVATE_LISTEN_SOCKET,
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
  const server = createServer(createRequestListener(deps, surface))
  // Headers and body must ARRIVE within these, so a slow client cannot pin a request.
  server.headersTimeout = 20_000
  server.requestTimeout = 30_000
  // The idle keep-alive must outlast Tailscale Serve's own: if Node closes an
  // idle pooled connection first, Serve can pick it for the next POST, does
  // not retry, and the client sees a 502 for a request that never arrived.
  server.keepAliveTimeout = 125_000
  return server
}

function ready() {
  logger.info("mcp_listening", {
    listen: LISTEN,
    privateListen: PRIVATE_LISTEN_SOCKET ? `unix:${PRIVATE_LISTEN_SOCKET}` : null,
    resource: config.RESOURCE_URL,
    authorize: config.AUTHORIZATION_ENDPOINT,
    timezone: config.TIMEZONE,
    commit: config.GIT_SHA,
  })
}

function listenOnSocket(server: ReturnType<typeof createServer>, socketPath: string, done: () => void) {
  // On a volume mounted into both this container and its Tailscale sidecar:
  // sharing a network namespace does not share a filesystem.
  mkdirSync(dirname(socketPath), { recursive: true })
  try {
    // A socket left behind by an unclean exit makes listen() fail with EADDRINUSE.
    unlinkSync(socketPath)
  } catch {
    /* not there: the normal case */
  }
  server.listen(socketPath, () => {
    // The sidecar runs as another user. The directory — a volume shared by
    // exactly these two containers — is the real boundary.
    chmodSync(socketPath, 0o666)
    done()
  })
}

const servers: ReturnType<typeof createServer>[] = []
if (LISTEN_SOCKET && PRIVATE_LISTEN_SOCKET) {
  const pub = makeServer("public")
  const priv = makeServer("private")
  servers.push(pub, priv)
  listenOnSocket(pub, LISTEN_SOCKET, () => listenOnSocket(priv, PRIVATE_LISTEN_SOCKET!, ready))
} else {
  const server = makeServer("all")
  servers.push(server)
  server.listen(LISTEN_PORT!, LISTEN_HOST!, ready)
}

function shutdown(signal: string) {
  logger.info("mcp_shutting_down", { signal })
  for (const server of servers) server.close()
  for (const socketPath of [LISTEN_SOCKET, PRIVATE_LISTEN_SOCKET]) {
    if (!socketPath) continue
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

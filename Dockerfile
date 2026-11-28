# syntax=docker/dockerfile:1
#
# Two images from one file. ALWAYS build with an explicit --target (compose
# does): BuildKit builds the LAST stage when none is named, which here is the
# MCP connector — a bare `docker build .` would hand you that, not the app.
#
#   target: app   the planner (Express API + built client), tailnet-only
#   target: mcp   the internet-facing MCP connector (mcp-server/), on its own tree
#
# Debian slim on Node 22 for both: better-sqlite3 ships prebuilt binaries for
# it, so no compiler is needed in either image.

# ═════════════════════════════════════════════════════════════════════════════
# The app
# ═════════════════════════════════════════════════════════════════════════════

FROM node:22-bookworm-slim AS app-build
WORKDIR /app

COPY client/package.json client/package-lock.json ./client/
RUN cd client && npm ci --no-audit --no-fund
COPY server/package.json server/package-lock.json ./server/
# tsx is a runtime dependency: the server runs TypeScript directly, in
# production too (AGENTS.md).
RUN cd server && npm ci --omit=dev --no-audit --no-fund

COPY shared ./shared
COPY client ./client
COPY server ./server

# Baked into the client bundle at build time; it is the public client ID.
ARG VITE_GOOGLE_CLIENT_ID=""
RUN test -n "$VITE_GOOGLE_CLIENT_ID" || (echo "VITE_GOOGLE_CLIENT_ID build arg is empty — set GOOGLE_CLIENT_ID in .env" >&2; exit 1)
RUN cd client && VITE_GOOGLE_CLIENT_ID="$VITE_GOOGLE_CLIENT_ID" npm run build

FROM node:22-bookworm-slim AS app
ENV NODE_ENV=production
WORKDIR /app
COPY --from=app-build --chown=node:node /app/server ./server
COPY --from=app-build --chown=node:node /app/shared ./shared
COPY --from=app-build --chown=node:node /app/client/dist ./client/dist
# Mount points owned by the runtime user, so the named volumes created from
# them are writable without running as root.
RUN mkdir -p /data /run/yearly && chown node:node /data /run/yearly
USER node
WORKDIR /app/server

# Declared last: an ARG invalidates every layer after it, and this changes on
# every deploy.
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
CMD ["node_modules/.bin/tsx", "src/index.ts"]

# ═════════════════════════════════════════════════════════════════════════════
# The MCP connector — a SEPARATE dependency tree, the only image on the public
# internet. Nothing from server/ or client/ is copied into these stages, and the
# build fails if that ever stops being true.
# ═════════════════════════════════════════════════════════════════════════════

FROM node:22-bookworm-slim AS mcp-build
WORKDIR /build
COPY mcp-server/package.json mcp-server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY mcp-server/tsconfig.json ./
COPY mcp-server/src ./src
COPY mcp-server/scripts ./scripts
RUN npm run chokepoint && npx tsc && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS mcp
ENV NODE_ENV=production
WORKDIR /app
COPY --from=mcp-build --chown=node:node /build/package.json ./
COPY --from=mcp-build --chown=node:node /build/node_modules ./node_modules
COPY --from=mcp-build --chown=node:node /build/dist ./dist
COPY --from=mcp-build --chown=node:node /build/scripts ./scripts
# Build gates, not comments: the app's packages must be unresolvable here, and
# the server must import cleanly with a complete config.
RUN node scripts/check-isolation.mjs --strict && \
    MCP_PUBLIC_ORIGIN=https://build.invalid MCP_TOKEN_SECRET=build-check-0123456789abcdef0123456789 \
    MCP_GOOGLE_CLIENT_ID=build.invalid MCP_ALLOWED_EMAILS=build@invalid \
    MCP_APP_DB_PATH=/nonexistent/yearly.db MCP_STORE_PATH=/tmp/build-check.db \
    node -e "import('./dist/server.js').then(() => console.log('connector imports cleanly'))" && \
    MCP_INTERNAL_LISTEN=unix:/tmp/build-check.sock MCP_ALLOWED_EMAILS=build@invalid \
    MCP_APP_DB_PATH=/nonexistent/yearly.db MCP_STORE_PATH=/tmp/build-check-int.db \
    node -e "import('./dist/server.js').then(() => console.log('internal-only imports cleanly'))"
RUN mkdir -p /data /run/mcp /run/mcp-internal && chown node:node /data /run/mcp /run/mcp-internal
USER node

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
CMD ["node", "dist/main.js"]

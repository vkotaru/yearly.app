#!/usr/bin/env bash
# Deploy the current checkout on the server. See SELF_HOSTING.md.
#
#   ./deploy.sh          the app only (tailnet-only)
#   ./deploy.sh --mcp    the app plus the MCP connector (public, for Claude)
#
# Builds, starts, then waits until the running containers report the commit
# that was just built — a 200 alone proves nothing (an SPA fallback also says 200).
set -euo pipefail
cd "$(dirname "$0")"

mcp=0
for arg in "$@"; do
  case "$arg" in
    --mcp) mcp=1 ;;
    *) echo "usage: $0 [--mcp]" >&2; exit 2 ;;
  esac
done

die() { echo "deploy: $*" >&2; exit 1; }

[ -f .env ] || die ".env is missing. cp .env.example .env and fill it in."
envval() { grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }

# The app must never be on the public internet.
[ "$(grep -c AllowFunnel tailscale/serve.json || true)" = "0" ] ||
  die "tailscale/serve.json contains AllowFunnel. The app is tailnet-only; refusing to deploy."

profiles=()
if [ "$mcp" = 1 ]; then
  for v in TS_MCP_AUTHKEY MCP_PUBLIC_ORIGIN MCP_TOKEN_SECRET MCP_ALLOWED_EMAILS GOOGLE_CLIENT_ID; do
    [ -n "$(envval "$v")" ] || die "$v is empty in .env (needed for --mcp)."
  done
  [ "$(envval MCP_TOKEN_SECRET)" != "$(envval JWT_SECRET)" ] || die "MCP_TOKEN_SECRET must differ from JWT_SECRET."
  profiles=(--profile mcp)
fi

GIT_SHA="$(git rev-parse --short HEAD)"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then GIT_SHA="$GIT_SHA-dirty"; fi
export GIT_SHA
echo "deploy: building $GIT_SHA"

docker compose "${profiles[@]}" build
docker compose "${profiles[@]}" up -d

# ── Smoke tests ──────────────────────────────────────────────

wait_for() { # <label> <command…> — retries until the output contains the commit
  local label="$1"; shift
  for _ in $(seq 1 30); do
    if out="$("$@" 2>/dev/null)" && grep -q "\"commit\":\"$GIT_SHA\"" <<<"$out"; then
      echo "deploy: $label is serving $GIT_SHA"
      return 0
    fi
    sleep 2
  done
  echo "deploy: $label never reported $GIT_SHA. Last response: ${out:-<none>}" >&2
  return 1
}

# The app, over its own socket from inside its container (it has no TCP port).
app_health() {
  docker compose exec -T app node -e '
    require("http").get({ socketPath: "/run/yearly/app.sock", path: "/api/health" }, (r) => {
      let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => console.log(d))
    }).on("error", () => process.exit(1))'
}
wait_for "app" app_health || die "check: docker compose logs app"

if [ "$mcp" = 1 ]; then
  origin="$(envval MCP_PUBLIC_ORIGIN)"; origin="${origin%/}"
  # Through the real Funnel, the way Claude reaches it.
  wait_for "mcp (public)" curl -fsS --max-time 5 "$origin/healthz" ||
    die "check: docker compose logs mcp tailscale-mcp — and that Funnel is enabled for tag:mcp"
  # The token endpoint must answer publicly; the consent screen must not, once moved.
  authz="$(envval MCP_AUTHORIZE_ORIGIN)"
  if [ -n "$authz" ] && [ "${authz%/}" != "$origin" ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$origin/authorize" || true)"
    [ "$code" = "404" ] || die "/authorize answered $code on the public origin; expected 404 once MCP_AUTHORIZE_ORIGIN is set."
    echo "deploy: /authorize is off the public origin"
  fi
fi

echo "deploy: done."

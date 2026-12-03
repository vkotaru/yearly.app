#!/usr/bin/env bash
# The only thing the deploy SSH key may run. sshd calls this as a forced command
# (authorized_keys `command="…/scripts/deploy-gate.sh",restrict`), puts what the
# client asked for in SSH_ORIGINAL_COMMAND, and gives the key no shell, no pty
# and no forwarding. Anything not listed below is refused.
#
#   ssh yearly-deploy deploy            # fast-forward the checked-out branch, then deploy
#   ssh yearly-deploy deploy main       # switch to a branch (fast-forward only) and deploy
#   ssh yearly-deploy deploy v1.2.3     # deploy a tag
#   ssh yearly-deploy status            # checkout, container states
#   ssh yearly-deploy logs [app|mcp|tailscale|tailscale-mcp|mcp-internal-proxy] [lines]
#   ssh yearly-deploy health            # the app's /api/health, over its socket
#
# deploy.sh's flags come from DEPLOY_FLAGS in .env (`--internal`, `--mcp`, or
# both), so every deploy brings up the same set of services.
#
# Install (once, on the server, from this checkout):
#   echo "command=\"$PWD/scripts/deploy-gate.sh\",restrict <public key>" >> ~/.ssh/authorized_keys
set -euo pipefail

# Everything runs from inside main(), and the file ends with `main; exit`, so
# bash has parsed the whole script before `git checkout` can rewrite it.
main() {
  cd "$(dirname "${BASH_SOURCE[0]}")/.."

  # Split on whitespace only; the words are matched against fixed patterns
  # below and never handed to a shell.
  local -a args
  read -r -a args <<<"${SSH_ORIGINAL_COMMAND:-}"

  case "${args[0]:-}" in
    deploy)
      [ "${#args[@]}" -le 2 ] || refuse
      update_checkout "${args[1]:-}"
      local -a flags=()
      local f
      for f in $(envval DEPLOY_FLAGS); do
        [[ "$f" == --internal || "$f" == --mcp ]] || {
          echo "deploy-gate: DEPLOY_FLAGS in .env may only hold --internal and --mcp (got '$f')" >&2
          exit 2
        }
        flags+=("$f")
      done
      exec ./deploy.sh "${flags[@]}"
      ;;
    status)
      [ "${#args[@]}" -eq 1 ] || refuse
      echo "checkout: $(git describe --tags --always) ($(git rev-parse --abbrev-ref HEAD))"
      echo "deploy flags: $(envval DEPLOY_FLAGS)"
      dc ps -a 2>/dev/null || echo "(docker compose ps failed)"
      ;;
    logs)
      local svc="${args[1]:-app}" lines="${args[2]:-100}"
      [ "${#args[@]}" -le 3 ] || refuse
      [[ "$svc" =~ ^(app|mcp|tailscale|tailscale-mcp|mcp-internal-proxy)$ ]] || refuse
      [[ "$lines" =~ ^[0-9]{1,4}$ ]] || refuse
      dc logs --no-color --tail="$lines" "$svc" 2>/dev/null
      ;;
    health)
      [ "${#args[@]}" -eq 1 ] || refuse
      # The app has no TCP port; ask it over its socket from inside its container.
      dc exec -T app node -e '
        require("http").get({ socketPath: "/run/yearly/app.sock", path: "/api/health" }, (r) => {
          let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => console.log(r.statusCode, d))
        }).on("error", (e) => { console.log("no answer:", e.code); process.exit(1) })'
      ;;
    *)
      refuse
      ;;
  esac
}

refuse() {
  echo "deploy-gate: refused: ${SSH_ORIGINAL_COMMAND:-<none>}" >&2
  echo "allowed: deploy [branch|vX.Y.Z] | status | logs [service] [lines] | health" >&2
  exit 2
}

envval() { [ -f .env ] && grep -E "^$1=" .env | tail -1 | cut -d= -f2- || true; }

# Every profile, so ps and logs show the connector's services too.
dc() { docker compose --env-file .env --profile mcp --profile mcp-internal "$@"; }

update_checkout() { # [ref] — never discards local changes, never rewrites history
  local ref="$1"
  if [ -n "$ref" ]; then
    [[ "$ref" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || "$ref" =~ ^[a-z0-9][a-z0-9._/-]{0,63}$ ]] || refuse
    [[ "$ref" != *..* ]] || refuse
  fi
  [ -z "$(git status --porcelain --untracked-files=no)" ] ||
    { echo "deploy-gate: the server's checkout has local changes; refusing to touch it." >&2; exit 1; }

  git fetch --quiet --prune --tags origin
  if [[ "$ref" =~ ^v[0-9] ]]; then
    git checkout --quiet --detach "refs/tags/$ref"
  else
    if [ -n "$ref" ]; then
      git rev-parse --verify --quiet "refs/remotes/origin/$ref" >/dev/null ||
        { echo "deploy-gate: no branch origin/$ref" >&2; exit 1; }
      git checkout --quiet "$ref" 2>/dev/null || git checkout --quiet -b "$ref" --track "origin/$ref"
    fi
    if git symbolic-ref --quiet HEAD >/dev/null; then
      git merge --quiet --ff-only '@{u}' ||
        { echo "deploy-gate: $(git rev-parse --abbrev-ref HEAD) has diverged from its upstream; fix it by hand." >&2; exit 1; }
    fi
  fi
  echo "deploy-gate: at $(git describe --tags --always) ($(git rev-parse --abbrev-ref HEAD))"
}

main
exit

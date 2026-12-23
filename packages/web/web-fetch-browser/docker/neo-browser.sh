#!/usr/bin/env bash
# Build, start, stop and check the two containers of the browser fetch provider.
#
#   neo-browser.sh build       build the two images from the package's lib/bin.js (run `pnpm run build:lib` first)
#   neo-browser.sh up          start the containers, then run the isolation self-test; a failed self-test stops them again
#   neo-browser.sh down        stop and remove the containers and their networks (the images stay)
#   neo-browser.sh status      containers, health, memory, socket and images
#   neo-browser.sh logs        the last log lines of both containers
#   neo-browser.sh selftest    the isolation self-test against the running containers (pass/fail table)
#   neo-browser.sh test        the functional test: a second, throwaway pair of containers and a local test web server
#
# Needs Docker with the compose plugin and Node on the host, and a user in the `docker` group. Never needs root.
#
# Environment (all optional):
#   NEO_BROWSER_RUN_DIR         directory the render socket is created in (default: ~/.local/state/neo-browser/run)
#   NEO_BROWSER_EXTRA_DENY      more addresses or networks the proxy must refuse, comma-separated
#   NEO_BROWSER_MAX_RENDERS     renders at once (default 2)
#   NEO_BROWSER_RENDER_MEMORY   memory limit of the render container (default 2g)
#   NEO_BROWSER_RENDER_CPUS     CPU limit of the render container (default 2.0)
#   NEO_BROWSER_INTERNAL_SUBNET, NEO_BROWSER_EGRESS_SUBNET, NEO_BROWSER_PROXY_IP, NEO_BROWSER_RENDER_IP
#                               the two /29 networks and the two addresses in the first, when the defaults collide
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
package=$(dirname "$here")

# Ranges no public site lives in and the shared policy does not list: documentation and the retired 6to4 relay.
readonly RESERVED_RANGES='192.0.2.0/24,198.51.100.0/24,203.0.113.0/24,192.88.99.0/24'

die() {
  echo "neo-browser: $*" >&2
  exit 1
}

# Every IPv4 address this host has: refused as a destination even when one of them is a public address.
host_addresses() {
  ip -4 -o addr show | awk '{ split($4, a, "/"); print a[1] }' | paste -sd, -
}

# Run a command in a session of its own, where an interrupt typed at the terminal does not reach it.
detached() {
  if command -v setsid > /dev/null 2>&1; then
    setsid "$@"
  else
    "$@"
  fi
}

# Export what compose.yml asks for. $1 is "live" or "test".
configure() {
  local stack=$1
  [ "$(id -u)" -ne 0 ] || die "run this as the user NEO runs as, not as root"
  export NEO_BROWSER_UID NEO_BROWSER_GID NEO_BROWSER_SECCOMP NEO_BROWSER_PROXY_DENY NEO_BROWSER_RUN_DIR
  NEO_BROWSER_UID=$(id -u)
  NEO_BROWSER_GID=$(id -g)
  NEO_BROWSER_SECCOMP="$here/seccomp-chromium.json"
  NEO_BROWSER_PROXY_DENY=$(host_addresses)${NEO_BROWSER_EXTRA_DENY:+,$NEO_BROWSER_EXTRA_DENY}
  if [ "$stack" = live ]; then
    NEO_BROWSER_RUN_DIR=${NEO_BROWSER_RUN_DIR:-$HOME/.local/state/neo-browser/run}
    NEO_BROWSER_PROXY_DENY="$NEO_BROWSER_PROXY_DENY,$RESERVED_RANGES"
    compose=(docker compose --project-name neo-browser --file "$here/compose.yml")
  else
    # The throwaway pair: other names, and a documentation range as its network, which this pair's proxy
    # does not refuse, so that a local server can stand in for the public web.
    export NEO_BROWSER_PREFIX=neo-browser-test NEO_BROWSER_BRIDGE_INTERNAL=neo-browser-tin NEO_BROWSER_BRIDGE_EGRESS=neo-browser-teg
    export NEO_BROWSER_INTERNAL_SUBNET=203.0.113.0/28 NEO_BROWSER_PROXY_IP=203.0.113.2 NEO_BROWSER_RENDER_IP=203.0.113.3
    export NEO_BROWSER_TEST_WEB_IP=203.0.113.4 NEO_BROWSER_EGRESS_SUBNET=172.30.253.0/29
    export NEO_BROWSER_MAX_RENDERS=2 NEO_BROWSER_MAX_HTML_BYTES=1000000
    NEO_BROWSER_RUN_DIR=$(mktemp -d "${TMPDIR:-/tmp}/neo-browser-test-run.XXXXXX")
    compose=(docker compose --project-name neo-browser-test --file "$here/compose.yml" --file "$here/compose.test.yml")
  fi
  # A trailing slash would hide a link from the check below.
  while [ "${NEO_BROWSER_RUN_DIR%/}" != "$NEO_BROWSER_RUN_DIR" ]; do
    NEO_BROWSER_RUN_DIR=${NEO_BROWSER_RUN_DIR%/}
  done
  case "$NEO_BROWSER_RUN_DIR" in
    /*) ;;
    *) die "NEO_BROWSER_RUN_DIR must be an absolute path" ;;
  esac
}

# The directory is mounted into the browser's container: before a start it has to be a directory of
# this user that holds the socket and nothing else. Stopping and looking do not ask for this, so that
# a file the container left there cannot keep `down` from running.
claim_run_dir() {
  mkdir -p "$NEO_BROWSER_RUN_DIR"
  [ ! -L "$NEO_BROWSER_RUN_DIR" ] || die "NEO_BROWSER_RUN_DIR must be a directory, not a link to one"
  if [ -n "$(find "$NEO_BROWSER_RUN_DIR/" -mindepth 1 ! -name render.sock -print -quit)" ]; then
    die "$NEO_BROWSER_RUN_DIR holds other files; give the socket a directory of its own"
  fi
  chmod 700 "$NEO_BROWSER_RUN_DIR"
}

# Wait until the render service answers on its socket.
wait_ready() {
  local container=$1 tries=60
  until docker exec "$container" node /app/service.mjs health 2> /dev/null; do
    tries=$((tries - 1))
    if [ "$tries" -le 0 ] || [ "$(docker inspect --format '{{.State.Running}}' "$container" 2> /dev/null)" != true ]; then
      docker logs --tail 20 "$container" >&2 || true
      return 1
    fi
    sleep 1
  done
}

command=${1:-}
case "$command" in
  build)
    [ -f "$package/lib/bin.js" ] || die "lib/bin.js is missing: run \`pnpm run build:lib\` at the repository root first"
    configure live
    "${compose[@]}" build
    ;;
  up)
    configure live
    claim_run_dir
    # Until the self-test has passed, every way out of this script removes the containers and the
    # socket: a start that failed, a self-test that failed, an interrupt, a closed terminal.
    verified=no
    withdraw() {
      [ "$verified" = no ] || return 0
      # A second interrupt must not stop the removal half way, and neither must a socket that cannot
      # be removed: the containers go whatever became of the file.
      trap '' INT TERM HUP
      rm -f "$NEO_BROWSER_RUN_DIR/render.sock" 2> /dev/null || true
      if detached "${compose[@]}" down > /dev/null 2>&1; then
        echo "neo-browser: not verified; the containers were removed, so the provider stays unavailable" >&2
      else
        echo "neo-browser: not verified, and the containers could NOT be removed: run \`$0 down\` before anything uses them" >&2
      fi
    }
    trap withdraw EXIT
    trap 'exit 130' INT TERM HUP
    "${compose[@]}" up --detach --no-build
    wait_ready neo-browser-render || die "the render service did not start"
    node "$here/selftest.mjs" || die "the isolation self-test failed"
    verified=yes
    echo "neo-browser: running; the render socket is $NEO_BROWSER_RUN_DIR/render.sock"
    ;;
  down)
    configure live
    rm -f "$NEO_BROWSER_RUN_DIR/render.sock" || echo "neo-browser: $NEO_BROWSER_RUN_DIR/render.sock could not be removed" >&2
    "${compose[@]}" down
    ;;
  status)
    configure live
    "${compose[@]}" ps --all
    docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}\t{{.PIDs}}' neo-browser-render neo-browser-proxy 2> /dev/null || true
    if [ -S "$NEO_BROWSER_RUN_DIR/render.sock" ]; then
      echo "socket: $NEO_BROWSER_RUN_DIR/render.sock ($(stat -c '%A %U' "$NEO_BROWSER_RUN_DIR/render.sock"))"
    else
      echo "socket: none at $NEO_BROWSER_RUN_DIR/render.sock"
    fi
    docker image ls --format 'table {{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.Size}}' --filter 'reference=neo-browser-*'
    ;;
  logs)
    configure live
    "${compose[@]}" logs --tail "${2:-50}"
    ;;
  selftest)
    node "$here/selftest.mjs"
    ;;
  test)
    configure test
    cleanup() {
      "${compose[@]}" down --timeout 5 > /dev/null 2>&1 || true
      rm -rf "$NEO_BROWSER_RUN_DIR"
    }
    trap cleanup EXIT
    "${compose[@]}" up --detach --no-build
    wait_ready neo-browser-test-render || die "the test render service did not start"
    node "$here/functional-test.mjs" "$NEO_BROWSER_RUN_DIR/render.sock"
    ;;
  *)
    sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 64
    ;;
esac

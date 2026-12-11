#!/usr/bin/env bash
set -euo pipefail

# TokenPulse Linux / WSL launcher
# Usage:
#   bash scripts/start-linux.sh                 # foreground web server on port 3847
#   bash scripts/start-linux.sh -d              # background daemon on port 3847
#   bash scripts/start-linux.sh -d -p 3848      # background daemon on port 3848
#   bash scripts/start-linux.sh status|stop|restart

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PORT="${TOKENPULSE_PORT:-3847}"
BACKGROUND=0
NO_OPEN=1
ACTION="start"

find_bin() {
  for candidate in \
    "$HOME/.local/bin/tokenpulse" \
    "$REPO_ROOT/target/release/tokenpulse-cli" \
    "$(command -v tokenpulse 2>/dev/null || true)" \
    "$(command -v tokenpulse-cli 2>/dev/null || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    start|stop|status|restart) ACTION="$1"; shift ;;
    -p|--port)
      [ "$#" -ge 2 ] || { printf 'error: --port requires a value\n' >&2; exit 2; }
      PORT="$2"; shift 2 ;;
    -d|--background) BACKGROUND=1; shift ;;
    --open) NO_OPEN=0; shift ;;
    --no-open) NO_OPEN=1; shift ;;
    -h|--help)
      cat <<'EOF'
TokenPulse Linux / WSL launcher

Usage: bash scripts/start-linux.sh [start|stop|status|restart] [options]

  -p, --port <port>   Listen port (default: $TOKENPULSE_PORT or 3847)
  -d, --background    Start detached in background and wait for /api/health
  --open              Open default browser after start
  --no-open           Do not open browser (default)
EOF
      exit 0 ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
  esac
done

BIN="$(find_bin || true)"
if [ -z "$BIN" ]; then
  printf 'TokenPulse binary not found. Run: bash scripts/install-linux.sh --with-web --start\n' >&2
  exit 1
fi

case "$ACTION" in
  status)
    exec "$BIN" status --style plain
    ;;
  stop)
    exec "$BIN" stop
    ;;
  restart)
    "$BIN" stop >/dev/null 2>&1 || true
    ARGS=(web --port "$PORT" --background --no-open)
    exec "$BIN" "${ARGS[@]}"
    ;;
  start)
    ARGS=(web --port "$PORT")
    [ "$NO_OPEN" = "1" ] && ARGS+=(--no-open)
    [ "$BACKGROUND" = "1" ] && ARGS+=(--background)
    exec "$BIN" "${ARGS[@]}"
    ;;
esac

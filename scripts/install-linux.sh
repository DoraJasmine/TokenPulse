#!/usr/bin/env bash
set -euo pipefail

# TokenPulse Linux / WSL installer (native Rust binary, zero Node.js runtime dependency)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

WITH_WEB=0
START=0
SKIP_BUILD=0
PORT="${TOKENPULSE_PORT:-3847}"
BIN_DIR="${TOKENPULSE_BIN_DIR:-$HOME/.local/bin}"
BINARY_PATH=""
MODIFY_PATH="${TOKENPULSE_MODIFY_PATH:-1}"

usage() {
  cat <<'EOF'
TokenPulse Linux / WSL installer

Usage: bash scripts/install-linux.sh [options]

  --with-web          Register systemd user service (tokenpulse-web.service)
  --port <port>       Port for systemd service (default: 3847)
  --start             Start or restart service immediately after install
  --binary <path>     Install a prebuilt tokenpulse binary instead of compiling
  --skip-build        Use existing target/release/tokenpulse-cli
  --bin-dir <dir>     Install directory (default: ~/.local/bin)
  -h, --help          Show this help
EOF
}

info() { printf '==> %s\n' "$1"; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --with-web) WITH_WEB=1; shift ;;
    --start) START=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --port)
      [ "$#" -ge 2 ] || { printf '--port requires a number\n' >&2; exit 2; }
      PORT="$2"; shift 2 ;;
    --binary)
      [ "$#" -ge 2 ] || { printf '--binary requires a path\n' >&2; exit 2; }
      BINARY_PATH="$2"; shift 2 ;;
    --bin-dir)
      [ "$#" -ge 2 ] || { printf '--bin-dir requires a directory\n' >&2; exit 2; }
      BIN_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "$(uname -s)" != "Linux" ]; then
  printf 'This installer supports Linux / WSL only.\n' >&2
  exit 1
fi

export PATH="$HOME/.cargo/bin:$BIN_DIR:$PATH"

if [ -n "$BINARY_PATH" ]; then
  [ -x "$BINARY_PATH" ] || { printf 'Binary is not executable: %s\n' "$BINARY_PATH" >&2; exit 1; }
  SRC_BIN="$BINARY_PATH"
else
  if [ "$SKIP_BUILD" = "0" ]; then
    if [ ! -f "$REPO_ROOT/frontend/dist/index.html" ] || command -v npm >/dev/null 2>&1; then
      if command -v npm >/dev/null 2>&1; then
        info "Building frontend assets"
        if [ ! -d "$REPO_ROOT/frontend/node_modules" ]; then
          npm --prefix "$REPO_ROOT/frontend" ci
        fi
        npm --prefix "$REPO_ROOT/frontend" run build
      fi
    fi
    command -v cargo >/dev/null 2>&1 || {
      printf 'cargo not found. Install Rust via https://rustup.rs or pass --binary <path>.\n' >&2
      exit 1
    }
    info "Building Release binary (tokenpulse-cli)"
    (cd "$REPO_ROOT" && cargo build --release --locked -p dm-cli)
  fi
  SRC_BIN="$REPO_ROOT/target/release/tokenpulse-cli"
  [ -x "$SRC_BIN" ] || { printf 'Built binary not found at %s\n' "$SRC_BIN" >&2; exit 1; }
fi

mkdir -p "$BIN_DIR"
info "Installing tokenpulse to $BIN_DIR/tokenpulse"
TMP_BIN="$BIN_DIR/.tokenpulse.new.$$"
cp "$SRC_BIN" "$TMP_BIN"
chmod 755 "$TMP_BIN"
mv -f "$TMP_BIN" "$BIN_DIR/tokenpulse"

# Maintain backward-compatible `doramonitor` symlink
ln -sfn "$BIN_DIR/tokenpulse" "$BIN_DIR/doramonitor"

"$BIN_DIR/tokenpulse" --version

if [ "$MODIFY_PATH" = "1" ]; then
  PROFILE="$HOME/.profile"
  MARKER="# TokenPulse command path"
  if ! grep -F "$MARKER" "$PROFILE" >/dev/null 2>&1; then
    printf '\n%s\nexport PATH="%s:$PATH"\n' "$MARKER" "$BIN_DIR" >> "$PROFILE"
  fi
fi

if [ "$WITH_WEB" = "1" ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"

  # Stop & disable legacy Node service if present so port does not conflict
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl --user list-unit-files doramonitor-web.service >/dev/null 2>&1; then
      info "Disabling legacy doramonitor-web.service"
      systemctl --user disable --now doramonitor-web.service >/dev/null 2>&1 || true
    fi
  fi

  UNIT_FILE="$UNIT_DIR/tokenpulse-web.service"
  info "Writing $UNIT_FILE (port $PORT)"
  cat > "$UNIT_FILE" <<EOF
[Unit]
Description=TokenPulse local AI usage dashboard (Web UI on $PORT)
After=default.target

[Service]
Type=simple
ExecStart=$BIN_DIR/tokenpulse web --port $PORT --no-open
Restart=on-failure
RestartSec=5
Environment=RUST_LOG=info

[Install]
WantedBy=default.target
EOF

  if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1; then
    systemctl --user enable tokenpulse-web.service >/dev/null 2>&1 || true
    if [ "$START" = "1" ]; then
      info "Restarting tokenpulse-web.service"
      systemctl --user restart tokenpulse-web.service
      sleep 1
      systemctl --user --no-pager status tokenpulse-web.service | head -n 12 || true
    fi
  else
    printf 'Note: systemd user instance unavailable; start manually with:\n'
    printf '  %s/tokenpulse web --port %s --background --no-open\n' "$BIN_DIR" "$PORT"
    if [ "$START" = "1" ]; then
      "$BIN_DIR/tokenpulse" stop >/dev/null 2>&1 || true
      "$BIN_DIR/tokenpulse" web --port "$PORT" --background --no-open
    fi
  fi
elif [ "$START" = "1" ]; then
  info "Starting TokenPulse in background (port $PORT)"
  "$BIN_DIR/tokenpulse" stop >/dev/null 2>&1 || true
  "$BIN_DIR/tokenpulse" web --port "$PORT" --background --no-open
fi

printf '\nTokenPulse installed successfully.\n'
printf '  CLI       : %s/tokenpulse (compat alias: doramonitor)\n' "$BIN_DIR"
printf '  Dashboard : http://127.0.0.1:%s\n' "$PORT"

#!/usr/bin/env bash
# Build distro-agnostic Linux .tar.gz archives for TokenPulse (Arch / CachyOS / Fedora /
# RHEL / openSUSE / Debian / Ubuntu / WSL2).
#
# Outputs (in target/release by default):
#   - tokenpulse-<VERSION>-linux-<ARCH>.tar.gz          (Headless CLI + Web UI + install.sh)
#   - tokenpulse-<VERSION>-linux-<ARCH>-desktop.tar.gz  (Full Desktop GUI + CLI + install.sh,
#                                                        built when target/release/TokenPulse exists)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SKIP_BUILD=0
OUT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1; shift ;;
    --out-dir)    OUT_DIR="${2:?--out-dir requires a path}"; shift 2 ;;
    -h|--help)
      echo "Usage: build-tarball-linux.sh [--skip-build] [--out-dir DIR]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

VERSION="$(sed -n 's/^version = "\([^"]*\)".*/\1/p' "$REPO_ROOT/Cargo.toml" | head -n 1)"
if [[ -z "$VERSION" ]]; then
  echo "ERROR: failed to parse workspace version from Cargo.toml" >&2
  exit 1
fi
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64)   TAR_ARCH="x86_64" ;;
  aarch64|arm64)  TAR_ARCH="aarch64" ;;
  *)              TAR_ARCH="$RAW_ARCH" ;;
esac

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  (cd "$REPO_ROOT" && npm --prefix frontend run build)
  (cd "$REPO_ROOT" && cargo build --release --locked -p dm-cli --bin tokenpulse-cli)
fi

CLI_BIN="$REPO_ROOT/target/release/tokenpulse-cli"
DESKTOP_BIN="$REPO_ROOT/target/release/TokenPulse"

if [[ ! -x "$CLI_BIN" ]]; then
  echo "ERROR: Missing compiled CLI binary at $CLI_BIN" >&2
  exit 1
fi

OUT_DIR="${OUT_DIR:-$REPO_ROOT/target/release}"
mkdir -p "$OUT_DIR"

STAGE="$(mktemp -d)"
chmod 0755 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT

# 1. Universal Headless Tarball (CLI + embedded Web UI + systemd unit + install.sh)
HEADLESS_DIR_NAME="tokenpulse-${VERSION}-linux-${TAR_ARCH}"
H_STAGE="$STAGE/$HEADLESS_DIR_NAME"
mkdir -p "$H_STAGE"
install -m 0755 "$CLI_BIN" "$H_STAGE/tokenpulse"
ln -sf "tokenpulse" "$H_STAGE/doramonitor"
cat > "$H_STAGE/tokenpulse-web.service" <<'EOF'
[Unit]
Description=TokenPulse local AI usage & quota dashboard (Web UI)
After=network.target

[Service]
Type=simple
ExecStart=%h/.local/bin/tokenpulse web --port 3847 --no-open
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
cat > "$H_STAGE/install.sh" <<'EOF'
#!/usr/bin/env sh
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
mkdir -p "$BIN_DIR"
install -m 0755 "$DIR/tokenpulse" "$BIN_DIR/tokenpulse"
ln -sf "tokenpulse" "$BIN_DIR/doramonitor"
if command -v systemctl >/dev/null 2>&1; then
  mkdir -p "${HOME}/.config/systemd/user"
  cp "$DIR/tokenpulse-web.service" "${HOME}/.config/systemd/user/tokenpulse-web.service"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi
echo "Installed TokenPulse CLI to $BIN_DIR/tokenpulse ($("$BIN_DIR/tokenpulse" --version))"
echo "Start Web UI: tokenpulse web --port 3847"
EOF
chmod 0755 "$H_STAGE/install.sh"

HEADLESS_TAR="$OUT_DIR/${HEADLESS_DIR_NAME}.tar.gz"
tar -czf "$HEADLESS_TAR" -C "$STAGE" "$HEADLESS_DIR_NAME"
echo "==> Built universal Linux headless tarball: $HEADLESS_TAR ($(du -h "$HEADLESS_TAR" | awk '{print $1}'))"

# 2. Universal Desktop Tarball (Tauri v2 GUI + CLI + desktop entry + icons + install.sh)
if [[ -x "$DESKTOP_BIN" ]]; then
  DESKTOP_DIR_NAME="tokenpulse-${VERSION}-linux-${TAR_ARCH}-desktop"
  D_STAGE="$STAGE/$DESKTOP_DIR_NAME"
  mkdir -p "$D_STAGE/icons"
  install -m 0755 "$DESKTOP_BIN" "$D_STAGE/TokenPulse"
  install -m 0755 "$CLI_BIN" "$D_STAGE/tokenpulse"
  ln -sf "tokenpulse" "$D_STAGE/doramonitor"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/32x32.png"      "$D_STAGE/icons/32x32.png"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128.png"    "$D_STAGE/icons/128x128.png"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128@2x.png" "$D_STAGE/icons/256x256.png"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/icon.png"       "$D_STAGE/icons/512x512.png"
  cp "$H_STAGE/tokenpulse-web.service" "$D_STAGE/tokenpulse-web.service"
  cat > "$D_STAGE/install.sh" <<'EOF'
#!/usr/bin/env sh
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
APP_DIR="${HOME}/.local/share/applications"
ICON_BASE="${HOME}/.local/share/icons/hicolor"
mkdir -p "$BIN_DIR" "$APP_DIR" \
  "$ICON_BASE/32x32/apps" "$ICON_BASE/128x128/apps" \
  "$ICON_BASE/256x256/apps" "$ICON_BASE/512x512/apps"
install -m 0755 "$DIR/TokenPulse" "$BIN_DIR/TokenPulse"
install -m 0755 "$DIR/tokenpulse" "$BIN_DIR/tokenpulse"
ln -sf "tokenpulse" "$BIN_DIR/doramonitor"
install -m 0644 "$DIR/icons/32x32.png"   "$ICON_BASE/32x32/apps/tokenpulse.png"
install -m 0644 "$DIR/icons/128x128.png" "$ICON_BASE/128x128/apps/tokenpulse.png"
install -m 0644 "$DIR/icons/256x256.png" "$ICON_BASE/256x256/apps/tokenpulse.png"
install -m 0644 "$DIR/icons/512x512.png" "$ICON_BASE/512x512/apps/tokenpulse.png"
cat > "$APP_DIR/tokenpulse.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=TokenPulse
GenericName=AI Usage & Quota Monitor
Comment=Local, privacy-first AI coding usage, cost, quota, session & MCP/Skills workbench
Exec=${BIN_DIR}/TokenPulse
Icon=tokenpulse
Terminal=false
Categories=Development;Utility;Monitor;
StartupNotify=true
StartupWMClass=TokenPulse
DESKTOP
chmod 0644 "$APP_DIR/tokenpulse.desktop"
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q "$APP_DIR" || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f "$ICON_BASE" || true
fi
echo "Installed TokenPulse Desktop & CLI to $BIN_DIR ($("$BIN_DIR/tokenpulse" --version))"
echo "Note (Arch/CachyOS/Fedora): ensure webkit2gtk-4.1 & gtk3 are installed for GUI mode."
EOF
  chmod 0755 "$D_STAGE/install.sh"

  DESKTOP_TAR="$OUT_DIR/${DESKTOP_DIR_NAME}.tar.gz"
  tar -czf "$DESKTOP_TAR" -C "$STAGE" "$DESKTOP_DIR_NAME"
  echo "==> Built universal Linux desktop tarball: $DESKTOP_TAR ($(du -h "$DESKTOP_TAR" | awk '{print $1}'))"
fi

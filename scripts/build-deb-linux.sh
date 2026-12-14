#!/usr/bin/env bash
# Build a Debian/Ubuntu .deb package for TokenPulse.
#
# Modes:
#   --desktop   Full Desktop (Tauri v2 GUI) + CLI + Web UI + .desktop launcher + icons
#   --headless  Lightweight CLI + embedded Web UI + systemd user service (zero GUI deps)
#   --auto      (default) Build --desktop if GTK3/WebKitGTK dev headers exist, else --headless
#
# Options:
#   --skip-build       Skip frontend & cargo release build (use existing target/release binaries)
#   --out-dir <DIR>    Output directory for the .deb (default: target/release)
#   -h, --help         Show this help
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="auto"
SKIP_BUILD=0
OUT_DIR=""

usage() {
  cat <<'EOF'
Usage: build-deb-linux.sh [--auto|--desktop|--headless] [--skip-build] [--out-dir DIR]

Build a Debian/Ubuntu .deb package for TokenPulse:
  --auto       Build full desktop+CLI .deb if GTK3/WebKitGTK dev libs are installed,
               otherwise fall back to lightweight headless CLI+Web .deb (default).
  --desktop    Require GTK3/WebKitGTK dev libs and build full GUI+CLI .deb.
  --headless   Build lightweight CLI+Web .deb with zero GUI dependencies.
  --skip-build Reuse already compiled binaries in target/release.
  --out-dir    Directory where the .deb file will be written (default: target/release).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --auto)       MODE="auto"; shift ;;
    --desktop)    MODE="desktop"; shift ;;
    --headless)   MODE="headless"; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --out-dir)    OUT_DIR="${2:?--out-dir requires a path}"; shift 2 ;;
    -h|--help)    usage; exit 0 ;;
    *)            echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "ERROR: dpkg-deb is required to build .deb packages." >&2
  exit 1
fi

has_gui_dev_deps() {
  command -v pkg-config >/dev/null 2>&1 \
    && pkg-config --exists webkit2gtk-4.1 gtk+-3.0 ayatana-appindicator3-0.1 2>/dev/null
}

if [[ "$MODE" == "auto" ]]; then
  if has_gui_dev_deps; then
    MODE="desktop"
  else
    echo "==> GTK3/WebKitGTK dev packages not found; falling back to --headless .deb."
    echo "    For full desktop GUI .deb, install:"
    echo "    sudo apt install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev"
    MODE="headless"
  fi
elif [[ "$MODE" == "desktop" ]] && ! has_gui_dev_deps && [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "ERROR: --desktop mode requires Tauri Linux GUI dev libraries." >&2
  echo "Install them on Ubuntu 22.04+ / Debian 12+ with:" >&2
  echo "  sudo apt update && sudo apt install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev" >&2
  exit 1
fi

VERSION="$(sed -n 's/^version = "\([^"]*\)".*/\1/p' "$REPO_ROOT/Cargo.toml" | head -n 1)"
if [[ -z "$VERSION" ]]; then
  echo "ERROR: failed to parse workspace version from Cargo.toml" >&2
  exit 1
fi
ARCH="$(dpkg --print-architecture 2>/dev/null || uname -m)"
case "$ARCH" in
  x86_64)  ARCH="amd64" ;;
  aarch64) ARCH="arm64" ;;
esac

if [[ -f "$HOME/.cargo/env" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  echo "==> Building frontend assets"
  (cd "$REPO_ROOT" && npm --prefix frontend run build)

  if [[ "$MODE" == "desktop" ]]; then
    echo "==> Building Release binaries (TokenPulse desktop + tokenpulse-cli)"
    (cd "$REPO_ROOT" && cargo build --release --locked -p dm-desktop --bin TokenPulse -p dm-cli --bin tokenpulse-cli)
  else
    echo "==> Building Release binary (tokenpulse-cli)"
    (cd "$REPO_ROOT" && cargo build --release --locked -p dm-cli --bin tokenpulse-cli)
  fi
fi

CLI_BIN="$REPO_ROOT/target/release/tokenpulse-cli"
DESKTOP_BIN="$REPO_ROOT/target/release/TokenPulse"

if [[ ! -x "$CLI_BIN" ]]; then
  echo "ERROR: Missing compiled CLI binary at $CLI_BIN" >&2
  exit 1
fi
if [[ "$MODE" == "desktop" && ! -x "$DESKTOP_BIN" ]]; then
  echo "ERROR: Missing compiled desktop binary at $DESKTOP_BIN" >&2
  exit 1
fi

OUT_DIR="${OUT_DIR:-$REPO_ROOT/target/release}"
mkdir -p "$OUT_DIR"

PKG_NAME="tokenpulse"
if [[ "$MODE" == "headless" ]]; then
  DEB_FILE="$OUT_DIR/${PKG_NAME}_${VERSION}_${ARCH}-headless.deb"
else
  DEB_FILE="$OUT_DIR/${PKG_NAME}_${VERSION}_${ARCH}.deb"
fi

STAGE="$(mktemp -d)"
chmod 0755 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/DEBIAN" \
         "$STAGE/usr/bin" \
         "$STAGE/usr/lib/systemd/user"

# Install CLI + legacy compat symlink
install -m 0755 "$CLI_BIN" "$STAGE/usr/bin/tokenpulse"
ln -sf "tokenpulse" "$STAGE/usr/bin/doramonitor"

# Install systemd user unit (users can enable with: systemctl --user enable --now tokenpulse-web.service)
cat > "$STAGE/usr/lib/systemd/user/tokenpulse-web.service" <<'EOF'
[Unit]
Description=TokenPulse local AI usage & quota dashboard (Web UI)
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/tokenpulse web --port 3847 --no-open
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
chmod 0644 "$STAGE/usr/lib/systemd/user/tokenpulse-web.service"

DEPENDS="libc6"
DESCRIPTION_EXTRA="Includes the tokenpulse CLI, embedded React 19 Web UI, and systemd user service."

if [[ "$MODE" == "desktop" ]]; then
  install -m 0755 "$DESKTOP_BIN" "$STAGE/usr/bin/TokenPulse"
  mkdir -p "$STAGE/usr/share/applications" \
           "$STAGE/usr/share/icons/hicolor/32x32/apps" \
           "$STAGE/usr/share/icons/hicolor/128x128/apps" \
           "$STAGE/usr/share/icons/hicolor/256x256/apps" \
           "$STAGE/usr/share/icons/hicolor/512x512/apps"

  install -m 0644 "$REPO_ROOT/src-tauri/icons/32x32.png"       "$STAGE/usr/share/icons/hicolor/32x32/apps/tokenpulse.png"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128.png"     "$STAGE/usr/share/icons/hicolor/128x128/apps/tokenpulse.png"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128@2x.png"  "$STAGE/usr/share/icons/hicolor/256x256/apps/tokenpulse.png"
  install -m 0644 "$REPO_ROOT/src-tauri/icons/icon.png"        "$STAGE/usr/share/icons/hicolor/512x512/apps/tokenpulse.png"

  cat > "$STAGE/usr/share/applications/tokenpulse.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=TokenPulse
GenericName=AI Usage & Quota Monitor
Comment=Local, privacy-first AI coding usage, cost, quota, session & MCP/Skills workbench
Exec=/usr/bin/TokenPulse
Icon=tokenpulse
Terminal=false
Categories=Development;Utility;Monitor;
StartupNotify=true
StartupWMClass=TokenPulse
EOF
  chmod 0644 "$STAGE/usr/share/applications/tokenpulse.desktop"

  DEPENDS="libc6, libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0, libayatana-appindicator3-1 | libappindicator3-1"
  DESCRIPTION_EXTRA="Includes the native Tauri v2 desktop application (TokenPulse), tokenpulse CLI, embedded Web UI, and systemd user service."
fi

INSTALLED_KB="$(du -sk "$STAGE" | awk '{print $1}')"

cat > "$STAGE/DEBIAN/control" <<EOF
Package: ${PKG_NAME}
Version: ${VERSION}
Section: utils
Priority: optional
Architecture: ${ARCH}
Installed-Size: ${INSTALLED_KB}
Maintainer: DoraJasmine <https://github.com/DoraJasmine/TokenPulse>
Homepage: https://github.com/DoraJasmine/TokenPulse
Depends: ${DEPENDS}
Description: Local, privacy-first AI coding usage, quota, session & MCP/Skills workbench
 TokenPulse monitors local AI coding tool usage, costs, official quotas,
 session histories, and MCP/Skills across Claude Code, Codex, Kimi Code,
 Grok Build (Cursor), Antigravity, ZCode, dsh, and Oh My Pi.
 .
 ${DESCRIPTION_EXTRA}
EOF
chmod 0644 "$STAGE/DEBIAN/control"

cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1 && [ -d /usr/share/applications ]; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1 && [ -d /usr/share/icons/hicolor ]; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
EOF
chmod 0755 "$STAGE/DEBIAN/postinst"

cat > "$STAGE/DEBIAN/prerm" <<'EOF'
#!/bin/sh
set -e
# User data in ~/.tokenpulse is intentionally preserved on uninstall.
exit 0
EOF
chmod 0755 "$STAGE/DEBIAN/prerm"

echo "==> Packaging Debian installer ($MODE mode) -> $DEB_FILE"
dpkg-deb --build --root-owner-group "$STAGE" "$DEB_FILE"

SIZE_HUMAN="$(du -h "$DEB_FILE" | awk '{print $1}')"
echo ""
echo "Debian package built successfully:"
echo "  Mode : $MODE"
echo "  File : $DEB_FILE ($SIZE_HUMAN)"
echo "  Install with: sudo apt install ./$(basename "$DEB_FILE")"

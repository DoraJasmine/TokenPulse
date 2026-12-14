#!/usr/bin/env bash
# Build universal Linux Desktop AppImage for TokenPulse (Arch / CachyOS / Fedora / Ubuntu / openSUSE / NixOS).
#
# Output (in target/release by default):
#   - TokenPulse-<VERSION>-<ARCH>.AppImage
#
# Usage:
#   bash scripts/build-appimage-linux.sh [--skip-build] [--out-dir DIR]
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
      echo "Usage: build-appimage-linux.sh [--skip-build] [--out-dir DIR]"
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
  x86_64|amd64)   APP_ARCH="x86_64" ;;
  aarch64|arm64)  APP_ARCH="aarch64" ;;
  *)              APP_ARCH="$RAW_ARCH" ;;
esac

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  (cd "$REPO_ROOT" && npm --prefix frontend run build)
  (cd "$REPO_ROOT" && cargo build --release --locked -p dm-desktop --bin TokenPulse -p dm-cli --bin tokenpulse-cli)
fi

CLI_BIN="$REPO_ROOT/target/release/tokenpulse-cli"
DESKTOP_BIN="$REPO_ROOT/target/release/TokenPulse"

if [[ ! -x "$DESKTOP_BIN" ]]; then
  echo "ERROR: Missing compiled Desktop binary at $DESKTOP_BIN" >&2
  exit 1
fi
if [[ ! -x "$CLI_BIN" ]]; then
  echo "ERROR: Missing compiled CLI binary at $CLI_BIN" >&2
  exit 1
fi

OUT_DIR="${OUT_DIR:-$REPO_ROOT/target/release}"
mkdir -p "$OUT_DIR"

WORK="$(mktemp -d)"
chmod 0755 "$WORK"
trap 'rm -rf "$WORK"' EXIT

APPDIR="$WORK/TokenPulse.AppDir"
mkdir -p \
  "$APPDIR/usr/bin" \
  "$APPDIR/usr/share/applications" \
  "$APPDIR/usr/share/icons/hicolor/32x32/apps" \
  "$APPDIR/usr/share/icons/hicolor/128x128/apps" \
  "$APPDIR/usr/share/icons/hicolor/256x256/apps" \
  "$APPDIR/usr/share/icons/hicolor/512x512/apps"

install -m 0755 "$DESKTOP_BIN" "$APPDIR/usr/bin/TokenPulse"
install -m 0755 "$CLI_BIN"     "$APPDIR/usr/bin/tokenpulse"
ln -sf "tokenpulse"            "$APPDIR/usr/bin/doramonitor"

install -m 0644 "$REPO_ROOT/src-tauri/icons/32x32.png"      "$APPDIR/usr/share/icons/hicolor/32x32/apps/tokenpulse.png"
install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128.png"    "$APPDIR/usr/share/icons/hicolor/128x128/apps/tokenpulse.png"
install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128@2x.png" "$APPDIR/usr/share/icons/hicolor/256x256/apps/tokenpulse.png"
install -m 0644 "$REPO_ROOT/src-tauri/icons/icon.png"       "$APPDIR/usr/share/icons/hicolor/512x512/apps/tokenpulse.png"

# Top-level icon & desktop entry required by AppImage specification
install -m 0644 "$REPO_ROOT/src-tauri/icons/128x128@2x.png" "$APPDIR/tokenpulse.png"
ln -sf "tokenpulse.png" "$APPDIR/.DirIcon"

cat > "$APPDIR/tokenpulse.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=TokenPulse
GenericName=AI Usage & Quota Monitor
Comment=Local, privacy-first AI coding usage, cost, quota, session & MCP/Skills workbench
Exec=TokenPulse
Icon=tokenpulse
Terminal=false
Categories=Development;Utility;Monitor;
StartupNotify=true
StartupWMClass=TokenPulse
EOF
cp "$APPDIR/tokenpulse.desktop" "$APPDIR/usr/share/applications/tokenpulse.desktop"

cat > "$APPDIR/AppRun" <<'EOF'
#!/usr/bin/env sh
set -eu
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
export PATH="${HERE}/usr/bin:${PATH:-/usr/bin:/bin}"
case "${1:-}" in
  web|status|stop|usage|sessions|quota|sync|remote-node|version|--version|-V)
    exec "${HERE}/usr/bin/tokenpulse" "$@"
    ;;
  *)
    exec "${HERE}/usr/bin/TokenPulse" "$@"
    ;;
esac
EOF
chmod 0755 "$APPDIR/AppRun"

APPIMAGETOOL=""
if command -v appimagetool >/dev/null 2>&1; then
  APPIMAGETOOL="$(command -v appimagetool)"
else
  TOOL_URL="https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-${APP_ARCH}.AppImage"
  APPIMAGETOOL="$WORK/appimagetool"
  echo "==> Downloading appimagetool (${APP_ARCH})..."
  curl -fSL --retry 3 --retry-delay 2 -o "$APPIMAGETOOL" "$TOOL_URL"
  chmod 0755 "$APPIMAGETOOL"
fi

APPIMAGE_OUT="$OUT_DIR/TokenPulse-${VERSION}-${APP_ARCH}.AppImage"
echo "==> Packaging Linux AppImage -> $APPIMAGE_OUT"
# Use --appimage-extract-and-run so appimagetool works in CI containers without FUSE.
if ARCH="$APP_ARCH" "$APPIMAGETOOL" --appimage-extract-and-run --no-appstream "$APPDIR" "$APPIMAGE_OUT" 2>/dev/null; then
  :
else
  ARCH="$APP_ARCH" "$APPIMAGETOOL" --no-appstream "$APPDIR" "$APPIMAGE_OUT"
fi

chmod 0755 "$APPIMAGE_OUT"
echo "==> Built Linux AppImage: $APPIMAGE_OUT ($(du -h "$APPIMAGE_OUT" | awk '{print $1}'))"

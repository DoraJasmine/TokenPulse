#!/usr/bin/env bash
# Build native RPM installer packages for TokenPulse (Fedora / RHEL / Rocky / AlmaLinux / openSUSE).
#
# Modes:
#   --desktop   (default) Full desktop package: Tauri v2 GUI (/usr/bin/TokenPulse) + CLI (/usr/bin/tokenpulse)
#                         + desktop launcher + icons + systemd user unit.
#   --headless            Headless server/CLI package only (/usr/bin/tokenpulse + systemd user unit).
#
# Usage:
#   bash scripts/build-rpm-linux.sh [--desktop|--headless] [--skip-build] [--out-dir DIR]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

MODE="desktop"
SKIP_BUILD=0
OUT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --desktop)    MODE="desktop"; shift ;;
    --headless)   MODE="headless"; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --out-dir)    OUT_DIR="${2:?--out-dir requires a path}"; shift 2 ;;
    -h|--help)
      echo "Usage: build-rpm-linux.sh [--desktop|--headless] [--skip-build] [--out-dir DIR]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v rpmbuild >/dev/null 2>&1; then
  echo "ERROR: rpmbuild not found. Install rpm (Debian/Ubuntu: sudo apt install rpm; Fedora: sudo dnf install rpm-build)." >&2
  exit 1
fi

VERSION="$(sed -n 's/^version = "\([^"]*\)".*/\1/p' "$REPO_ROOT/Cargo.toml" | head -n 1)"
if [[ -z "$VERSION" ]]; then
  echo "ERROR: failed to parse workspace version from Cargo.toml" >&2
  exit 1
fi
RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64)   RPM_ARCH="x86_64" ;;
  aarch64|arm64)  RPM_ARCH="aarch64" ;;
  *)              RPM_ARCH="$RAW_ARCH" ;;
esac

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  (cd "$REPO_ROOT" && npm --prefix frontend run build)
  if [[ "$MODE" == "desktop" ]]; then
    (cd "$REPO_ROOT" && cargo build --release --locked -p dm-desktop --bin TokenPulse -p dm-cli --bin tokenpulse-cli)
  else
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
  echo "ERROR: Missing compiled Desktop binary at $DESKTOP_BIN" >&2
  exit 1
fi

OUT_DIR="${OUT_DIR:-$REPO_ROOT/target/release}"
mkdir -p "$OUT_DIR"

RPMTOP="$(mktemp -d)"
chmod 0755 "$RPMTOP"
trap 'rm -rf "$RPMTOP"' EXIT

mkdir -p "$RPMTOP/BUILD" "$RPMTOP/BUILDROOT" "$RPMTOP/RPMS" "$RPMTOP/SOURCES" "$RPMTOP/SPECS" "$RPMTOP/SRPMS"

if [[ "$MODE" == "desktop" ]]; then
  RPM_OUT="$OUT_DIR/tokenpulse-${VERSION}-1.${RPM_ARCH}.rpm"
  REQUIRES_LINE="Requires: libgtk-3.so.0()(64bit), libwebkit2gtk-4.1.so.0()(64bit)"
  SUMMARY_TEXT="Local, privacy-first AI coding usage, quota, session & MCP/Skills desktop workbench"
else
  RPM_OUT="$OUT_DIR/tokenpulse-${VERSION}-1.${RPM_ARCH}-headless.rpm"
  REQUIRES_LINE=""
  SUMMARY_TEXT="Local, privacy-first AI coding usage, quota & session dashboard (CLI + Web UI)"
fi

SPEC_FILE="$RPMTOP/SPECS/tokenpulse.spec"
cat > "$SPEC_FILE" <<EOF
%define _build_id_links none
%define debug_package %{nil}

Name:           tokenpulse
Version:        ${VERSION}
Release:        1
Summary:        ${SUMMARY_TEXT}
License:        MIT
URL:            https://github.com/DoraJasmine/TokenPulse
BuildArch:      ${RPM_ARCH}
AutoReqProv:    no
${REQUIRES_LINE}

%description
TokenPulse monitors local and multi-device AI coding tool usage, costs,
official quotas, session histories, and MCP/Skills across Claude Code, Codex,
Kimi Code, Antigravity, Cursor, ZCode, dsh, and Oh My Pi.

%install
mkdir -p %{buildroot}/usr/bin
mkdir -p %{buildroot}/usr/lib/systemd/user
install -m 0755 "${CLI_BIN}" %{buildroot}/usr/bin/tokenpulse
ln -sf tokenpulse %{buildroot}/usr/bin/doramonitor

cat > %{buildroot}/usr/lib/systemd/user/tokenpulse-web.service <<'UNIT'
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
UNIT
chmod 0644 %{buildroot}/usr/lib/systemd/user/tokenpulse-web.service
EOF

if [[ "$MODE" == "desktop" ]]; then
  cat >> "$SPEC_FILE" <<EOF
install -m 0755 "${DESKTOP_BIN}" %{buildroot}/usr/bin/TokenPulse
mkdir -p %{buildroot}/usr/share/applications
mkdir -p %{buildroot}/usr/share/icons/hicolor/32x32/apps
mkdir -p %{buildroot}/usr/share/icons/hicolor/128x128/apps
mkdir -p %{buildroot}/usr/share/icons/hicolor/256x256/apps
mkdir -p %{buildroot}/usr/share/icons/hicolor/512x512/apps
install -m 0644 "${REPO_ROOT}/src-tauri/icons/32x32.png"      %{buildroot}/usr/share/icons/hicolor/32x32/apps/tokenpulse.png
install -m 0644 "${REPO_ROOT}/src-tauri/icons/128x128.png"    %{buildroot}/usr/share/icons/hicolor/128x128/apps/tokenpulse.png
install -m 0644 "${REPO_ROOT}/src-tauri/icons/128x128@2x.png" %{buildroot}/usr/share/icons/hicolor/256x256/apps/tokenpulse.png
install -m 0644 "${REPO_ROOT}/src-tauri/icons/icon.png"       %{buildroot}/usr/share/icons/hicolor/512x512/apps/tokenpulse.png

cat > %{buildroot}/usr/share/applications/tokenpulse.desktop <<'DESKTOP'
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
DESKTOP
chmod 0644 %{buildroot}/usr/share/applications/tokenpulse.desktop
EOF
fi

cat >> "$SPEC_FILE" <<'EOF'

%post
if command -v update-desktop-database >/dev/null 2>&1 && [ -d /usr/share/applications ]; then
  update-desktop-database -q /usr/share/applications || :
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1 && [ -d /usr/share/icons/hicolor ]; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || :
fi

%files
/usr/bin/tokenpulse
/usr/bin/doramonitor
/usr/lib/systemd/user/tokenpulse-web.service
EOF

if [[ "$MODE" == "desktop" ]]; then
  cat >> "$SPEC_FILE" <<'EOF'
/usr/bin/TokenPulse
/usr/share/applications/tokenpulse.desktop
/usr/share/icons/hicolor/32x32/apps/tokenpulse.png
/usr/share/icons/hicolor/128x128/apps/tokenpulse.png
/usr/share/icons/hicolor/256x256/apps/tokenpulse.png
/usr/share/icons/hicolor/512x512/apps/tokenpulse.png
EOF
fi

echo "==> Building RPM package ($MODE mode) -> $RPM_OUT"
rpmbuild -bb \
  --define "_topdir ${RPMTOP}" \
  --define "_rpmdir ${RPMTOP}/RPMS" \
  --target "${RPM_ARCH}" \
  "$SPEC_FILE"

BUILT_RPM="$(find "$RPMTOP/RPMS" -type f -name '*.rpm' | head -n 1)"
if [[ -z "$BUILT_RPM" || ! -f "$BUILT_RPM" ]]; then
  echo "ERROR: rpmbuild finished without producing an .rpm file" >&2
  exit 1
fi

cp -f "$BUILT_RPM" "$RPM_OUT"
echo "==> Built Linux RPM ($MODE): $RPM_OUT ($(du -h "$RPM_OUT" | awk '{print $1}'))"

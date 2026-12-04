#!/bin/bash
# Trinity Agency 메뉴 막대 앱 빌드·설치 (macOS)
#
#   bash desktop/macos/build.sh             빌드 후 ~/Applications 에 설치하고 실행
#   bash desktop/macos/build.sh --no-open   설치만 (실행하지 않음)
#   bash desktop/macos/build.sh --no-install  빌드만 (경로 출력)
#   bash desktop/macos/build.sh --uninstall   앱·로그인 항목 제거 (로그는 남김)
#
# Google Drive 폴더에서는 실행 권한(x 비트)이 사라지므로 빌드는 Drive 밖 임시 폴더에서 하고,
# 완성된 .app 만 ~/Applications 로 복사한다. 앱은 이 저장소 폴더의 서버를 그대로 실행한다.
set -euo pipefail

APP_NAME="Trinity Agency"
BUNDLE_ID="com.trinity-agency.menubar"
EXE_NAME="TrinityAgency"
INSTALL_DIR="${TRINITY_INSTALL_DIR:-$HOME/Applications}"
INSTALLED="$INSTALL_DIR/$APP_NAME.app"
LAUNCH_AGENT="$HOME/Library/LaunchAgents/$BUNDLE_ID.plist"

OPEN=1
INSTALL=1
for arg in "$@"; do
  case "$arg" in
    --no-open) OPEN=0 ;;
    --no-install) INSTALL=0; OPEN=0 ;;
    --uninstall)
      osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
      sleep 1
      pkill -f "$APP_NAME.app/Contents/MacOS/$EXE_NAME" >/dev/null 2>&1 || true
      rm -f "$LAUNCH_AGENT"
      rm -rf "$INSTALLED"
      echo "제거했습니다: $INSTALLED (로그는 ~/Library/Logs/TrinityAgency 에 남아 있습니다)"
      exit 0 ;;
    *) echo "알 수 없는 옵션: $arg" >&2; exit 2 ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || { echo "macOS 에서만 빌드할 수 있습니다." >&2; exit 1; }
command -v swiftc >/dev/null || { echo "swiftc 가 없습니다. 'xcode-select --install' 로 Command Line Tools 를 설치하세요." >&2; exit 1; }

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SRC_DIR/../.." && pwd)"
[[ -f "$PROJECT_DIR/server/index.js" ]] || { echo "프로젝트 폴더를 찾지 못했습니다: $PROJECT_DIR" >&2; exit 1; }

NODE_PATH_BIN="$(command -v node || true)"
[[ -n "$NODE_PATH_BIN" ]] || echo "⚠ node 가 PATH 에 없습니다. 앱 실행 시 다시 찾습니다." >&2
if [[ ! -f "$PROJECT_DIR/web/out/index.html" ]]; then
  echo "⚠ web/out 이 없습니다. 웹 UI 를 먼저 빌드하세요 (npm run build)." >&2
fi

BUILD_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/trinity-app.XXXXXX")"
trap 'rm -rf "$BUILD_ROOT"' EXIT
APP="$BUILD_ROOT/$APP_NAME.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

echo "▸ 컴파일 중 (swiftc)…"
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" \
  -o "$APP/Contents/MacOS/$EXE_NAME" "$SRC_DIR/TrinityAgency.swift" -framework AppKit

echo "▸ 아이콘 생성 중…"
"$APP/Contents/MacOS/$EXE_NAME" --render-iconset "$BUILD_ROOT/AppIcon.iconset"
iconutil -c icns -o "$APP/Contents/Resources/AppIcon.icns" "$BUILD_ROOT/AppIcon.iconset"

VERSION="$(node -p "require('$PROJECT_DIR/package.json').version" 2>/dev/null || echo 1.0.0)"
PLIST="$APP/Contents/Info.plist"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>$APP_NAME</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleExecutable</key><string>$EXE_NAME</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
</dict>
</plist>
EOF
# 경로에 공백·한글이 있어도 안전하도록 plutil 로 값을 넣는다
plutil -insert TrinityProjectDir -string "$PROJECT_DIR" "$PLIST"
plutil -insert TrinityPath -string "$PATH" "$PLIST"
[[ -n "$NODE_PATH_BIN" ]] && plutil -insert TrinityNodePath -string "$NODE_PATH_BIN" "$PLIST"
plutil -lint "$PLIST" >/dev/null

echo "▸ 서명 중 (ad-hoc)…"
codesign --force --sign - "$APP" >/dev/null 2>&1

if [[ "$INSTALL" == 0 ]]; then
  OUT_TMP="${TMPDIR:-/tmp}/trinity-app-build"
  rm -rf "$OUT_TMP" && mkdir -p "$OUT_TMP"
  ditto "$APP" "$OUT_TMP/$APP_NAME.app"
  echo "빌드 완료: $OUT_TMP/$APP_NAME.app"
  exit 0
fi

# 실행 중이면 먼저 종료 (서버도 함께 내려간다)
if pgrep -f "$APP_NAME.app/Contents/MacOS/$EXE_NAME" >/dev/null 2>&1; then
  echo "▸ 실행 중인 앱 종료 중…"
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do pgrep -f "$APP_NAME.app/Contents/MacOS/$EXE_NAME" >/dev/null 2>&1 || break; sleep 0.25; done
  pkill -f "$APP_NAME.app/Contents/MacOS/$EXE_NAME" >/dev/null 2>&1 || true
fi

mkdir -p "$INSTALL_DIR"
rm -rf "$INSTALLED"
ditto "$APP" "$INSTALLED"
echo "✔ 설치 완료: $INSTALLED"
echo "  프로젝트 폴더: $PROJECT_DIR"
echo "  서버 로그:     ~/Library/Logs/TrinityAgency/server.log"

if [[ "$OPEN" == 1 ]]; then
  open "$INSTALLED"
  echo "▸ 실행했습니다. 메뉴 막대의 사람 세 명 아이콘을 확인하세요."
fi

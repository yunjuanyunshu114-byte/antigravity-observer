#!/bin/zsh
set -e
cd "${0:A:h}"

REPO_ROOT="${0:A:h:h}"
APP="build/GeminiNekoObserver.app"
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" && -x "$HOME/.local/bin/node" ]]; then
  NODE_BIN="$HOME/.local/bin/node"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "找不到 Node.js（需要 Node.js 18+）"
  exit 1
fi

command -v swiftc >/dev/null || { echo "需要先装 Xcode 命令行工具：xcode-select --install"; exit 1; }

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/macos" "$APP/Contents/Resources/hud"

if [[ "$1" == "--native" ]]; then
  ARCH="$(uname -m)"
  swiftc -O -target "${ARCH}-apple-macos13" -o "$APP/Contents/MacOS/GeminiNekoObserver" Sources/main.swift \
    -framework AppKit -framework WebKit -framework UniformTypeIdentifiers \
    2> >(grep -v -E 'deprecated|^\s*(\||`|[0-9]+ \|)' >&2)
else
  TMPB="$(mktemp -d)"
  trap 'rm -rf "$TMPB"' EXIT
  for ARCH in arm64 x86_64; do
    swiftc -O -target "${ARCH}-apple-macos13" -o "$TMPB/$ARCH" Sources/main.swift \
      -framework AppKit -framework WebKit -framework UniformTypeIdentifiers \
      2> >(grep -v -E 'deprecated|^\s*(\||`|[0-9]+ \|)' >&2)
  done
  lipo -create "$TMPB/arm64" "$TMPB/x86_64" -output "$APP/Contents/MacOS/GeminiNekoObserver"
fi

cp bridge_server.cjs hud.html "$APP/Contents/Resources/macos/"
cp "$REPO_ROOT/hud/main_bridge.js" "$REPO_ROOT/hud/preload_hud.js" "$APP/Contents/Resources/hud/"
printf '%s\n' "$NODE_BIN" > "$APP/Contents/Resources/node_path.txt"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>io.github.yunjuanyunshu114-byte.gemini-neko-observer</string>
  <key>CFBundleName</key><string>Gemini 猫娘观察台</string>
  <key>CFBundleExecutable</key><string>GeminiNekoObserver</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.4.0</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict></plist>
PLIST

codesign --force --sign - "$APP" 2>/dev/null
echo "打包完成：$PWD/$APP"

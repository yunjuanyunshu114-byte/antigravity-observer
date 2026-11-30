#!/bin/zsh
set -e
cd "${0:A:h}"

REPO_ROOT="${0:A:h:h}"
NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" && -x "$HOME/.local/bin/node" ]]; then
  NODE_BIN="$HOME/.local/bin/node"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "找不到 Node.js（需要 Node.js 18+）"
  exit 1
fi

"$NODE_BIN" "$REPO_ROOT/setup.cjs" --sidecar-only
./build.sh

LABEL="io.github.yunjuanyunshu114-byte.gemini-neko-observer"
SRC_APP="build/GeminiNekoObserver.app"
DEST="$HOME/Applications/GeminiNekoObserver.app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_=$(id -u)

launchctl bootout "gui/$UID_/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
pkill -f 'GeminiNekoObserver.app/Contents/MacOS/GeminiNekoObserver' 2>/dev/null || true
sleep 0.3

mkdir -p "$HOME/Applications" "$HOME/Library/LaunchAgents"
rm -rf "$DEST"
ditto "$SRC_APP" "$DEST"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DEST/Contents/MacOS/GeminiNekoObserver</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
</dict></plist>
PL

launchctl bootstrap "gui/$UID_" "$PLIST"
sleep 1.2
echo "✦ Gemini 猫娘观察台 (macOS 版) 已安装并启动！"
echo "  顶部菜单栏右侧已出现 🐱 图标，Antigravity 窗口右下角可见猫娘挂件。"

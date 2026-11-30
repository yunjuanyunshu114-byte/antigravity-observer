#!/bin/zsh
set -e

LABEL="io.github.yunjuanyunshu114-byte.gemini-neko-observer"
DEST="$HOME/Applications/GeminiNekoObserver.app"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/GeminiNekoObserver.log"
PLUGIN_DIR="$HOME/.gemini/config/plugins/gemini-neko-cockpit"
UID_=$(id -u)

launchctl bootout "gui/$UID_/$LABEL" 2>/dev/null || true
pkill -f 'GeminiNekoObserver.app/Contents/MacOS/GeminiNekoObserver' 2>/dev/null || true
rm -f "$PLIST" "$LOG" "$PLUGIN_DIR/.macos_overlay.lock"
rm -rf "$DEST"

if [[ "$1" == "--all" ]]; then
  rm -rf "$PLUGIN_DIR"
  echo "已卸载 Gemini 猫娘观察台及全部 Sidecar/皮肤/配置数据。"
else
  echo "已卸载 Gemini 猫娘观察台 macOS 浮层（Sidecar 与个人配置保留在 $PLUGIN_DIR；如需一并删除请加 --all）。"
fi

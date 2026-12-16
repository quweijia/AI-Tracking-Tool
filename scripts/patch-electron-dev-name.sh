#!/usr/bin/env bash
# 将 dev 模式的 Electron 壳应用显示名改为「视序 - AI 走查工作台」。
#
# 背景：macOS dev 模式（npm run dev）的顶部菜单栏与 Dock 悬停名称，由
# node_modules/electron/dist 下壳应用 bundle 的 Info.plist 决定，
# 主进程 app.setName() 管不到；且 npm install 会把 bundle 还原为 Electron.app，
# 因此本脚本挂到 package.json 的 postinstall 重复执行，已改过则直接跳过。
set -euo pipefail
cd "$(dirname "$0")/.."

APP_NAME="视序 - AI 走查工作台"
ELECTRON_PKG="node_modules/electron"
DIST="$ELECTRON_PKG/dist"

# 仅 macOS 且 electron 二进制已安装时执行
case "$(uname -s)" in Darwin) ;; *) exit 0 ;; esac
[ -d "$DIST" ] || exit 0

APP_DIR="$(find "$DIST" -maxdepth 1 -name '*.app' -print -quit)"
[ -n "$APP_DIR" ] || exit 0

PLIST="$APP_DIR/Contents/Info.plist"
CURRENT_NAME="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleName' "$PLIST" 2>/dev/null || true)"
CURRENT_BASE="$(basename "$APP_DIR")"
if [ "$CURRENT_NAME" = "$APP_NAME" ] && [ "$CURRENT_BASE" = "$APP_NAME.app" ]; then
  exit 0
fi

echo "▶ 修改 dev Electron 壳应用显示名：$CURRENT_BASE → $APP_NAME.app"

# 1) 改显示名（菜单栏 / Dock 悬停）。
#    CFBundleIdentifier 保持不动，避免 dev 应用丢失屏幕录制等系统授权。
set_plist_key() {
  /usr/libexec/PlistBuddy -c "Set :$1 $2" "$PLIST" 2>/dev/null \
    || /usr/libexec/PlistBuddy -c "Add :$1 string $2" "$PLIST"
}
set_plist_key CFBundleName "$APP_NAME"
set_plist_key CFBundleDisplayName "$APP_NAME"

# 2) bundle 目录改名
if [ "$CURRENT_BASE" != "$APP_NAME.app" ]; then
  mv "$APP_DIR" "$DIST/$APP_NAME.app"
fi
APP_DIR="$DIST/$APP_NAME.app"

# 3) 改动 Info.plist 后原 ad-hoc 签名失效（Apple Silicon 会拒绝启动），
#    需重签并保留 Electron 运行所需的 JIT 等 entitlements
ENT_TMP="$(mktemp)"
codesign -d --entitlements - --xml "$APP_DIR" > "$ENT_TMP" 2>/dev/null || true
if [ -s "$ENT_TMP" ]; then
  codesign --force --deep --sign - --entitlements "$ENT_TMP" "$APP_DIR"
else
  codesign --force --deep --sign - "$APP_DIR"
fi
rm -f "$ENT_TMP"

# 4) 同步 electron 包的二进制定位文件（cli.js 依据它找到可执行文件）
printf '%s.app/Contents/MacOS/Electron' "$APP_NAME" > "$ELECTRON_PKG/path.txt"

echo "✓ dev 壳应用名称已更新为「$APP_NAME」"

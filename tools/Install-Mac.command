#!/bin/zsh
# Minecraft Server Manager — macOS installer
# Double-click this file. It picks the right app for your chip,
# copies it to Applications, clears the quarantine flag, and opens it.
cd "$(dirname "$0")"

if [[ "$(uname -m)" == "arm64" ]]; then
  APP="Minecraft Server Manager (Apple Silicon).app"
else
  APP="Minecraft Server Manager (Intel).app"
fi

if [[ ! -d "$APP" ]]; then
  echo "ERROR: $APP not found next to this installer."
  read "?Press Enter to close..."
  exit 1
fi

DEST="/Applications"
[[ -w /Applications ]] || DEST="$HOME/Applications"
mkdir -p "$DEST"

echo "Installing to $DEST ..."
rm -rf "$DEST/Minecraft Server Manager.app"
cp -R "$APP" "$DEST/Minecraft Server Manager.app" || { echo "Copy failed."; read "?Enter..."; exit 1; }

# Strip the quarantine flag so Gatekeeper doesn't complain
xattr -dr com.apple.quarantine "$DEST/Minecraft Server Manager.app" 2>/dev/null
xattr -cr "$DEST/Minecraft Server Manager.app" 2>/dev/null

echo "Installed! Opening Minecraft Server Manager..."
open "$DEST/Minecraft Server Manager.app"

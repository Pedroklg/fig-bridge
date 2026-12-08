#!/usr/bin/env bash
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${FIG_BRIDGE_HOME:-$HOME/.fig-bridge}"
WITH_COMPARE=0 SKILL=1 ASK_TOKEN=0 PLUGIN_DIR_ARG=""

while [ $# -gt 0 ]; do
  arg="$1"; shift
  case "$arg" in
    --with-compare) WITH_COMPARE=1 ;;
    --no-skill) SKILL=0 ;;
    --token) ASK_TOKEN=1 ;;
    --plugin-dir) [ $# -gt 0 ] || { echo "--plugin-dir needs a path"; exit 1; }; PLUGIN_DIR_ARG="$1"; shift ;;
    --plugin-dir=*) PLUGIN_DIR_ARG="${arg#--plugin-dir=}" ;;
    -h|--help) echo "usage: bash scripts/install.sh [--with-compare] [--token] [--no-skill] [--plugin-dir <path>]"; exit 0 ;;
    *) echo "unknown option: $arg"; exit 1 ;;
  esac
done

command -v node >/dev/null || { echo "Node.js 18+ is required (e.g. nvm install 22)"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Node.js 18+ is required"; exit 1; }

FIG_BRIDGE_HOME="$DEST" node "$SRC/scripts/check-running.mjs" || true
PLUGIN_DIR="$(FIG_BRIDGE_HOME="$DEST" node "$SRC/scripts/plugin-dir.mjs" "$PLUGIN_DIR_ARG")" || exit 1

mkdir -p "$DEST"
rm -rf "$DEST/server"
cp -r "$SRC/server" "$DEST/"
mkdir -p "$DEST/tools"
cp "$SRC"/tools/*.mjs "$SRC/tools/package.json" "$DEST/tools/"
echo "✓ files installed to $DEST"

ENV_FILE="$DEST/.env"
[ -f "$ENV_FILE" ] || cp "$SRC/.env.example" "$ENV_FILE"
chmod 600 "$ENV_FILE"
if [ "$ASK_TOKEN" = 1 ]; then
  read -rsp "Paste your Figma personal access token and press Enter: " TOKEN; echo
  tmp="$(mktemp)"
  grep -v '^FIGMA_TOKEN=' "$ENV_FILE" > "$tmp" || true
  printf 'FIGMA_TOKEN=%s\n' "$TOKEN" >> "$tmp"
  mv "$tmp" "$ENV_FILE" && chmod 600 "$ENV_FILE"
  unset TOKEN
  echo "✓ token saved in $ENV_FILE (readable only by your user)"
fi
if ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?FIG_BRIDGE_SECRET=.*[^[:space:]"'\'']' "$ENV_FILE"; then
  SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  if [ -s "$ENV_FILE" ] && [ "$(tail -c1 "$ENV_FILE" | wc -l)" -eq 0 ]; then
    printf '\n' >> "$ENV_FILE"
  fi
  printf 'FIG_BRIDGE_SECRET=%s\n' "$SECRET" >> "$ENV_FILE"
  unset SECRET
  chmod 600 "$ENV_FILE"
fi

CONFIG_FILE="$DEST/config.json"
[ -f "$CONFIG_FILE" ] || printf '{}\n' > "$CONFIG_FILE"

rm -rf "$DEST/plugin" "$PLUGIN_DIR"
FIG_BRIDGE_HOME="$DEST" node "$SRC/scripts/build-plugin.mjs" "$PLUGIN_DIR"
if [ "$PLUGIN_DIR" != "$DEST/plugin" ]; then
  echo "✓ plugin built in $PLUGIN_DIR (outside $DEST; remove it too when uninstalling)"
fi

if [ "$WITH_COMPARE" = 1 ]; then
  (cd "$DEST/tools" && npm install --no-fund --no-audit --silent)
  (cd "$DEST/tools" && (npx --yes playwright install chromium || npx --yes playwright install --with-deps chromium))
  echo "✓ comparison and measurement tools installed in $DEST/tools"
fi

if [ "$SKILL" = 1 ]; then
  for dir in "$SRC"/skill/*/; do
    name="$(basename "$dir")"
    mkdir -p "$HOME/.claude/skills/$name"
    cp "$dir/SKILL.md" "$HOME/.claude/skills/$name/SKILL.md"
    echo "✓ skill $name installed to ~/.claude/skills/$name"
  done
fi

if command -v claude >/dev/null; then
  claude mcp remove fig-bridge -s user >/dev/null 2>&1 || true
  claude mcp add fig-bridge -s user -- node "$DEST/server/index.mjs" >/dev/null
  echo "✓ MCP registered in Claude Code (user scope)"
else
  echo "! Claude Code not found. After installing it, run:"
  echo "  claude mcp add fig-bridge -s user -- node $DEST/server/index.mjs"
fi

MANIFEST="$PLUGIN_DIR/manifest.json"
echo
echo "Last step, in Figma: Plugins → Development → Import plugin from manifest…"
if [ -n "${WSL_DISTRO_NAME:-}" ]; then
  WIN_MANIFEST="\\\\wsl.localhost\\$WSL_DISTRO_NAME$(printf '%s' "$MANIFEST" | tr '/' '\\')"
  echo "  Figma Desktop on Windows: $WIN_MANIFEST"
  echo "  Figma client inside Linux: $MANIFEST"
else
  echo "  $MANIFEST"
fi
echo 'If you change "port" in config.json, run the installer again and re-import the plugin in Figma.'

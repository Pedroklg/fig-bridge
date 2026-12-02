# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.5.0] - 2026-12-01

### Added
- Snapshot and CLI settings are configurable through `.env`: `FIG_BRIDGE_SNAPSHOT_SCALE`, `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH`, `FIG_BRIDGE_SNAPSHOT_LIMIT`, `FIG_BRIDGE_PLUGIN_WAIT_SEC` and `FIG_BRIDGE_SKIP_PAGES`.
- `FIG_BRIDGE_HOST` in `.env.example`.
- The page-skip pattern is now sent by the server to the plugin; `--skip <regex>` on the CLI overrides the configured default.
- CLI `--limit <n>` to cap the screens rebuilt in one run (the MCP `snapshot` tool takes a `limit` too). The CLI also validates `--scale` and `--limit`.
- Invalid numeric settings in `.env` fall back to their defaults with a log message.
- `scripts/build-plugin.mjs` builds the plugin from `plugin/manifest.template.json` and `plugin/ui.html` with the configured port. After changing `FIG_BRIDGE_PORT`, run the installer again and re-import the plugin in Figma.
- Standard repository files: `LICENSE` (MIT), `CONTRIBUTING.md`, this changelog, and a `description` in `tools/package.json`.
- Portuguese (Brazil) setup guide in `docs/pt-BR/SETUP.md`.

### Changed
- Snapshot screens now live in `screens/` (snapshot format 3). Existing snapshots are rebuilt once on the next run, and the old `telas/` folder is removed.
- Snapshot dates use ISO format.
- Server, plugin, installer and tool messages are in English.
- Installers copy `server/` and `tools/` and build the plugin instead of copying it as is.
- Tests run on a free port against a neutral sample design, so they work while another fig-bridge listens on port 3790.
- The README is in English and the skills (`fig-bridge`, `figma-snapshot`) were rewritten in English with the new snapshot vocabulary. The root `SETUP.md` was replaced by `docs/pt-BR/SETUP.md`.
- The plugin reads `figma.fileKey` defensively and tolerates an empty value.
- `.gitignore` now also lists `.figma/`.

### Removed
- `enablePrivatePluginApi` from the plugin manifest. It was only used to read `figma.fileKey`, which is not essential.
- The old single-file `skill/SKILL.md`; the skills live in `skill/fig-bridge/` and `skill/figma-snapshot/`.

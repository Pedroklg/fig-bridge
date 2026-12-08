# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.7.3] - 2026-12-08

### Fixed
- Duplicating a view-only file while a Figma side panel was open, such as Comments, failed: fig-bridge took the panel for the "Where do you want your duplicate?" dialog and listed its comment buttons as destinations. It now finds the dialog by its title text, uses that title, and only offers buttons from that dialog, never from a side panel. After a pick, a later level is accepted only if it is a new dialog or one whose title changed. When no duplicate dialog appears, the error says so and names the other open panels.

## [0.7.2] - 2026-12-08

### Added
- `open.duplicateTeam` (`FIG_BRIDGE_OPEN_DUPLICATE_TEAM`): the team to pick when Figma asks where to put a duplicate and lists several.

### Fixed
- Duplicating a view-only file no longer times out when Figma asks "Where do you want your duplicate?" (accounts in a team or plan). `open` picks the only destination, or the one in `open.duplicateTeam`, including a second level such as drafts or a project. With several teams and no setting, it closes the dialog and fails with the destination names. On failure the dialog is closed, and the error now says which dialog and options were on screen.

## [0.7.1] - 2026-12-08

Upgrading: run the installer again. With the figma-linux-next snap, the plugin moves to `~/fig-bridge-plugin/`: remove the old plugin under Plugins → Development → Manage plugins in development and import the manifest path the installer prints.

### Added
- `config.example.json` lists every setting with its default. The installer still creates `~/.fig-bridge/config.json` as `{}`.

### Fixed
- `open` / `open_file` with `duplicate: "auto"` now duplicates view-only files whose "Ask to edit" button renders after the canvas. Detection waits up to 10 s for a viewer marker or the editing tools, checks again if the plugin does not connect, and also recognizes "Get admin access" and "Request sent". Editable files are still never duplicated.
- The plugin now runs in the figma-linux-next snap. The snap cannot read hidden folders in your home, so Figma failed with `Unable to load code` when loading `~/.fig-bridge/plugin`. When the snap is installed, `install.sh` builds the plugin in `~/fig-bridge-plugin/` and prints that manifest path. New `--plugin-dir <path>` option; with the snap, a path inside a hidden folder is refused. After upgrading, remove the old plugin in Figma and import the new manifest.

## [0.7.0] - 2026-12-07

Upgrading: run the installer again, which creates `~/.fig-bridge/config.json`. If `~/.fig-bridge/.env` has settings other than `FIG_BRIDGE_SECRET` and `FIGMA_TOKEN`, move them to `config.json` (see [docs/configuration.md](docs/configuration.md)); they are now ignored with a warning. Close older Claude Code sessions so the new version serves the plugin.

### Added
- `config` CLI command: shows each setting, where it came from and the config file paths, with secrets masked.
- `open` finds the figma-linux-next data folder of snap, flatpak and native installs, or uses `open.userDataDir`.
- `open` duplicates view-only files to your drafts with Figma's "Duplicate to your drafts", only when the owner allows copies. Copies are reused from `~/.fig-bridge/copies.json`; `--duplicate`, `--no-duplicate` and `--fresh-copy` (MCP `duplicate`, `freshCopy`) override it. A copy's snapshot goes to the original's `.figma/<name>/` folder.
- `open` takes several links: links to the same file open once, files open one at a time, a failure does not stop the rest, and a summary is printed.
- `SECURITY.md` explains how to report a vulnerability privately.

### Changed
- Preferences live in `~/.fig-bridge/config.json`; `.env` keeps only `FIG_BRIDGE_SECRET` and `FIGMA_TOKEN`. `FIG_BRIDGE_*` environment variables still override `config.json`.
- `status` warns when an older fig-bridge is still serving after an upgrade. From 0.7.0 on, an older server hands over to the newer one when idle. The installers warn when fig-bridge is running.
- The skills tell the agent to call `open_file` on Linux when no file is connected and the user gave a Figma link.

### Fixed
- `open` recognizes a running snap install launched through `/snap/bin/figma-linux-next`.

## [0.6.0] - 2026-12-02

Upgrading: run the installer again (it generates the new shared secret), then close and reopen the plugin in Figma. The first snapshot after upgrading rebuilds every screen once, because the screen hash changed.

### Added
- `open` CLI command and `open_file` MCP tool (Linux with figma-linux-next, Node.js 22+): open a Figma link, start the plugin, wait for it to connect and optionally run `snapshot`. See [docs/open.md](docs/open.md).
- `FIG_BRIDGE_SCREEN_TYPES` / `--types` / MCP `types` to choose which node types count as screens, and `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE` for top-level components and instances.
- `-h` / `--help` in the CLI; `--flag=value` syntax.

### Security
- Every local HTTP endpoint except `/health` requires a per-install shared secret (`FIG_BRIDGE_SECRET`), generated by the installers and embedded in the plugin build.
- Requests with a non-loopback `Host` or an `Origin` other than `null` are rejected; request bodies are size-capped; `FIG_BRIDGE_HOST` is restricted to loopback.
- `export_batch` and snapshot cleanup can no longer write or delete outside their folders.

### Changed
- Snapshot treats only `FRAME` and `GROUP` as screens by default, plus top-level components and instances whose smaller side is at least 320 px.
- Default `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH` is 4 (was 2).
- Text content in `tree.txt` and `css.txt` is kept up to 2000 characters (was clipped at 80).
- Missing or empty settings use their defaults; numeric settings are validated; `.env` inline comments are ignored. `.env.example` lists every setting with its default.
- Snapshot listing is faster on large files and runs per page; PNGs travel as binary; the screen hash also detects image, gradient, effect, vector and prototype changes.
- The CLI rejects unknown flags. MCP `snapshot` with `limit: 0` lists screens without rebuilding.
- README shortened; reference material moved to `docs/`. The WSL installer prints both the Windows and the Linux manifest paths.

### Fixed
- `snapshot --pages` no longer deletes the screens of other pages.
- An interrupted snapshot keeps the screens it did not reach; `manifest.json` is written atomically.
- Changing `--scale`, CSS depth or `--json` rebuilds the affected screens.
- If the plugin closes during a snapshot, the run stops once and keeps the previous `tokens.json`.
- Snapshot paths use `/`, so a project shared between Windows and WSL is not rebuilt every run; sections with the same name no longer collide; `|` in names no longer breaks `INDEX.md`.
- Observed fonts in `tokens.md` include fonts with auto line height.
- Results no longer come from a stale cache for up to 20 s after an edit, and edits on other pages are detected.
- The hub no longer keeps large results in memory; a closed plugin or a bad result fails fast instead of waiting for the timeout; a plugin restarted in the same file no longer leaves a ghost client; long jobs no longer make the next call fail with "no Figma file connected".
- A follower no longer takes over or repeats a slow call; an invalid port no longer crashes the MCP server; secrets containing `$` survive the plugin build.
- Instance node ids in URLs, per-file dedupe, REST cache errors, and fidelity tools with special characters in paths.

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

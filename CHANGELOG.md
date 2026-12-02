# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- `open` CLI command (`node cli.mjs open <url> [--restart] [--dev-mode] [--snapshot] …`) and `open_file` MCP tool (registered on Linux only) to launch or reuse `figma-linux-next` with loopback CDP (`--remote-debugging-port=0`), open a Figma file link (converting `/proto/` to `/design/`), start the `fig-bridge` development plugin through Quick Actions, wait for the plugin to connect, and optionally run `snapshot` (`server/figma-app.mjs`, `docs/open.md`; requires Node.js 22+).
- Configuration variables `FIG_BRIDGE_FIGMA_APP`, `FIG_BRIDGE_FIGMA_ARGS`, and `FIG_BRIDGE_OPEN_TIMEOUT_SEC` in `server/config.mjs` and `.env.example`.

### Security
- Require a per-install shared secret (`FIG_BRIDGE_SECRET`, sent in `X-Fig-Bridge-Secret` and verified with `crypto.timingSafeEqual`) on every local HTTP endpoint except `/health` and `OPTIONS`. Installers generate a 32-byte random hex secret in `~/.fig-bridge/.env` when missing, `scripts/build-plugin.mjs` injects it into `plugin/ui.html`, and the server enters `error` role if it is unset.
- Allow only the `X-Fig-Bridge-Secret` header in CORS (plus `Access-Control-Allow-Private-Network` for the preflight), rejecting requests whose `Origin` header is present and not literally `null` (403).
- Validate the `Host` header against loopback addresses on the configured port (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`) to prevent DNS rebinding (403).
- Enforce request body size limits (`readBody` aborts with 413): 1 MB on `/event` and `/rpc`, 512 MB on `/result`.
- Restrict `FIG_BRIDGE_HOST` to loopback addresses (`127.0.0.1`, `localhost`, `::1`), logging a warning and falling back to `127.0.0.1` otherwise.

### Changed
- README shortened; reference material moved to `docs/` (`install.md`, `snapshot.md`, `security.md`, `fidelity.md`, `troubleshooting.md`).
- `scripts/install.sh` under WSL now also prints the Linux manifest path (`/home/<user>/.fig-bridge/plugin/manifest.json`) alongside the `\\wsl.localhost\...` path for Figma Desktop on Windows.
- Snapshot now treats only `FRAME` and `GROUP` nodes as screens by default, plus top-level `COMPONENT` and `INSTANCE` nodes whose smaller side is at least `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE` px (default `320`; `0` disables). Smaller loose `COMPONENT`/`INSTANCE` and `COMPONENT_SET` nodes are ignored unless configured via `FIG_BRIDGE_SCREEN_TYPES`, CLI `--types <A,B>`, or the MCP `snapshot` tool's `types` parameter.
- Missing, empty, or whitespace-only values in `.env` or environment variables now fall back to defaults without numeric parse warnings (use `^$` for `FIG_BRIDGE_SKIP_PAGES` to skip no pages).
- Reorganized `.env.example` into grouped sections with every configuration variable commented out with its default value (except `FIGMA_TOKEN=`).
- Clarified the disconnected-plugin message returned by `status` and `pickClient` to instruct opening the file in Figma Desktop and keeping the plugin window open.
- Increased the default `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH` from `2` to `4` (`server/config.mjs`, `.env.example`, `docs/snapshot.md`).
- Increased the text content limit in `treeText` and `cssText` (`server/format.mjs`) from 80 to 2000 characters while keeping the 80-character clip for node names.
- Faster snapshot listing and screen extraction: `snapshot_list` now runs a synchronous structural hash per screen without async `summarize`/`getMainComponentAsync` calls, `snapshot` lists screens one page at a time (`pagesOnly` + `pageIds`) with per-page progress logging, `snapshot_screen` traverses each screen once (memoizing `getMainComponentAsync`, setting `figma.skipInvisibleInstanceChildren = true`, and overlapping `summarize`, bounded-concurrency `cssTree`, and `JSON_REST_V1`), and `find_nodes` uses `findAllWithCriteria` for type filters and early-exit DFS for name queries.
- Screen PNGs (`export_png_bytes`) and section overviews (`export_section_overview`) now transfer as raw binary (`kind=bin`) between the plugin and hub instead of base64-encoded JSON.

### Fixed

- The server drops a plugin client when its connection closes, and the plugin reports when it started, so a plugin restarted in the same file no longer receives commands meant for the old instance.
- `snapshot` with `--pages` (or MCP `pages`) now carries previously snapshotted screens and sections from unfiltered pages untouched into `manifest.json` and `INDEX.md` instead of deleting them, while still removing screens on regex-skipped, excluded, or deleted pages.
- `snapshot` seeds `manifest.json` from previous entries before the build loop and writes it atomically (temp file + rename) at most every 10 rebuilt screens or 5 s, plus at the end and in `finally`, so interrupted or `--limit`-capped runs keep unvisited screens.
- `snapshot` now stores `scale`, `cssDepth`, and `json` per screen in `manifest.json` and rebuilds when `--scale`, CSS depth, or `--json` (missing `node.json`) changes.
- When the plugin disconnects mid-run (`no Figma file connected` or `plugin ... closed`), `snapshot` stops the screen loop, saves `manifest.json`, reports the abort once in the summary and `INDEX.md`, and keeps previous `tokens.json`/`tokens.md` if `get_tokens` or `resolve_tokens` fails.
- `snapshot` stores `dir` in `manifest.json` and `INDEX.md` with POSIX `/` separators and normalizes backslash paths on read so snapshots shared between Windows and WSL do not trigger full rebuilds.
- `snapshot` tracks and keys section folders and `changedSections` by section id instead of name (disambiguating duplicate section slugs on the same page with the id slug, refreshing section `_overview.png` when a screen is removed, and escaping `|` and newlines in `INDEX.md` table cells).
- Hardened path handling: `snapshot` checks that old screen directories resolve inside `<base>/screens/` before `rmSync`, `safeName` maps dot-only names to `_`, `save()` rejects paths outside `config.out`, and `rest_get_nodes` hashes filenames longer than 100 characters.
- `snapshot` now collects observed colors, fonts (including `Auto` line-height and hyphenated family names), radii, and gaps from structured `tree` data per screen (preserving counts on unchanged screens) instead of regex-parsing `tree.txt`, and counts component and flow screen usage by screen id rather than name.
- Plugin now waits for initial file/page metadata before opening its first long-poll and pushes later `info` updates to `/event` (debounced 200 ms), removing the up-to-20 s stale-cache and startup window; `full: true` now also bypasses the hub cache.
- Plugin now subscribes to document-wide `documentchange` after `loadAllPagesAsync()` so edits on unvisited pages invalidate cached reads; `get_tokens` and `resolve_tokens` are now uncached.
- Bulk commands (`snapshot_screen`, `snapshot_list`, `export_*`, `get_node_json`) are no longer held in the hub cache, and the remaining read cache is capped at 50 MB and purged on version bumps and plugin disconnects.
- Closing the plugin mid-command or receiving malformed JSON on `/result` now rejects pending callers immediately instead of waiting for `FIG_BRIDGE_TIMEOUT_MS`; overlapping `/next` polls for the same client no longer drop the live connection, and `stop()` clears selection waiters.
- Follower RPC timeouts now accommodate long `wait_for_selection` calls without spurious leader takeover or retries, ignore `TimeoutError`/abort for failover, and share a single takeover attempt across concurrent calls.
- Numeric settings in `.env` and environment variables are now range-validated (e.g. `FIG_BRIDGE_PORT` 1–65535, positive timeouts/scale, non-negative limits/CSS depth) with warnings and default fallbacks, unquoted inline `#` comments in `.env` are stripped, `server/index.mjs` handles startup failures cleanly and stops the hub on stdin close, and `FIG_BRIDGE_PREVIEW_MAX=0` safely skips preview downscaling.
- `scripts/build-plugin.mjs` now preserves `$` sequences (such as `$&`) in custom `FIG_BRIDGE_SECRET` values and enforces `0600` permissions on `ui.html` when overwriting an existing file.
- Plugin UI now reports serialization failures as error results and retries a failed `POST /result` once.
- Incremental screen hashes now include image fill `imageHash`, gradient stops and transforms, effect parameters (type, radius, offset, color, spread, visibility), `rotation`, `opacity`, `blendMode`, `letterSpacing`, `lineHeight`, vector geometry lengths, and prototype `reactions` without changing `tree.txt` output (existing snapshots will perform one full rebuild after upgrading).
- `snapshot_list` now descends into nested `SECTION` nodes (assigning each screen to its innermost section), `cssTree` enforces its 2000-node cap inside the child loop, and `export_png` with `preview: false` no longer renders a discarded preview PNG.
- CLI (`server/cli.mjs`) now uses `util.parseArgs` (`strict: true` per subcommand) supporting `--flag=value`, `-h`/`--help` (exit 0), exit 1 when no subcommand is given, shared `withHub` lifecycle, `waitForPlugin` reuse honoring `--file` (`server/wait.mjs`), and shared `scale`/`limit` validation with the MCP `snapshot` tool (`limit: 0` runs list-only mode instead of falling back to 40).
- Unified Figma URL and node ID parsing into `server/figma-url.mjs` (supporting `I`-prefixed instance node IDs across `figma-app.mjs`, `rest.mjs`, and `tools.mjs`, with a non-throwing `tryParseFigmaUrl` wrapper in `rest.mjs`).
- `open` (`server/figma-app.mjs`) now bounds CDP WebSocket open (10 s) and `send` calls (remaining deadline, max 15 s), rejects pending calls on `close()`, clears unresolved `"Figma"` tab titles to `''` so `waitForPlugin` matches a single new client, sends `Shift+D` (`--dev-mode`) only on the first attempt, strips ` (deleted)` and checks `<userData>/SingletonLock` for running instances, and reports immediate non-zero child exits without waiting 30 s.
- `server/tools.mjs` and `server/rest.mjs`: scoped repeat-call dedupe (`lastSent`) per `buildTools` call and connected file, validated non-empty `nodeIds` in `export_batch`, added `nodeId` to `rest_get_nodes` schema, treated corrupt REST cache JSON as a miss, and reported S3 image download errors separately from `api.figma.com`/`FIGMA_TOKEN` errors.
- `tools/measure.mjs` and `tools/render-html.mjs`: used `pathToFileURL` for local HTML paths, closed Chromium in `try/finally`, respected `--threshold 0`, guarded missing `absoluteBoundingBox`, and restricted `hex()` to `rgb(`/`rgba(`.
- Extracted shared style formatting helpers in `plugin/code.js` (`get_tokens` and `resolve_tokens` now share `lineHeightOf` 0.1 px rounding) and dropped unused symbols and legacy `telas/` cleanup.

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

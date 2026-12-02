# Snapshot (`.figma/`)

[Back to README](../README.md)

A snapshot is a local copy of one Figma file, stored in `.figma/<file>/` in the project where you run it. The agent reads it during development without calling Figma again.

## Contents of `.figma/<file>/`

- `INDEX.md`: pages, sections and screens with id, size and folder. Start here.
- `screens/<page>/<section>/<screen>-<id>/` with `screen.png`, `tree.txt` and `css.txt` (and `node.json` with `--json`). Screens outside sections sit directly under `screens/<page>/`. Each section also gets an `_overview.png`.
- `tokens.md` and `tokens.json`: variables and styles used in the screens, those defined in the file, and the most frequent colors, fonts, radii and gaps observed.
- `components.md`: components used, variants and counts.
- `flows.md`: prototype navigation between screens, and component state changes listed separately.
- `icons/*.svg` with `--icons`.
- `manifest.json`: bookkeeping for incremental updates.

## Usage

Create or update it from Claude Code ("take a snapshot of the Figma file in this project", tool `snapshot`) or from a terminal in the project root:

Linux / macOS / WSL:

```bash
node ~/.fig-bridge/server/cli.mjs snapshot
```

Windows (PowerShell):

```powershell
node $HOME\.fig-bridge\server\cli.mjs snapshot
```

The CLI waits up to `FIG_BRIDGE_PLUGIN_WAIT_SEC` seconds (default `120`) for the plugin to connect.

## Options

| Option | Effect |
| --- | --- |
| `--force` | Rebuild everything from scratch (default: only changed screens) |
| `--file <name>` | Figma file name, if more than one is connected (CLI waits until this file connects) |
| `--pages <a,b>` | Only pages whose name contains any of these terms (replaces the skip pattern; keeps previously snapshotted screens on other pages) |
| `--scale <n>` | PNG scale (default `FIG_BRIDGE_SNAPSHOT_SCALE`, `2`) |
| `--limit <n>` | Max screens to rebuild in this run (default: no limit; `0` = list only) |
| `--json` | Save `node.json` per screen (large; only needed for `measure`) |
| `--icons` | Export used icons to `icons/*.svg` |
| `--skip <regex>` | Regex of page names to skip (default `FIG_BRIDGE_SKIP_PAGES`) |
| `--types <a,b>` | Node types treated as screens (default `FIG_BRIDGE_SCREEN_TYPES`, `FRAME,GROUP`) |
| `-h`, `--help` | Show CLI usage and exit `0` |

Both `--flag value` and `--flag=value` forms are accepted; unknown flags and missing option values exit `1`.

## Incremental behavior

Each screen gets a content hash. A run rebuilds only screens whose hash, scale or CSS depth changed (or when `--json` is passed for a screen missing `node.json`), removes screens deleted in Figma, and keeps the rest. When using `--pages`, screens on other pages stay untouched. A screen that fails does not stop the others and is listed in `INDEX.md`; if the plugin disconnects mid-run, the snapshot stops cleanly, saves progress, and keeps previous tokens.

## Limitations

- The plugin must be open in that file. Figma runs one plugin at a time.
- The MCP tool rebuilds at most `FIG_BRIDGE_SNAPSHOT_LIMIT` screens per call (default `40`). If the summary reports pending screens, call it again. Passing `limit: 0` (or `--limit 0`) runs list-only mode, updating `INDEX.md`, docs, and removals without rebuilding screens.
- Only top-level `FRAME` and `GROUP` nodes (and those directly inside a `SECTION`) — plus top-level `COMPONENT` and `INSTANCE` nodes whose smaller side is at least `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE` px (default `320`; `0` disables) — are listed as screens by default; smaller components/instances and `COMPONENT_SET` nodes on the canvas are ignored. Pass `--types` (or `types` in the MCP tool) or set `FIG_BRIDGE_SCREEN_TYPES` to include them.
- Pages skipped by the name pattern (`FIG_BRIDGE_SKIP_PAGES`) and hidden frames are left out.
- CSS depth is limited (default `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH`, `4`).
- Icons are detected by a size heuristic (component at most 64×64 px with no text).
- Only prototype actions that navigate to a node, go back, or open a URL become flows.
- `node.json` is large and off by default.

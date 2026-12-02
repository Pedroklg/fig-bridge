# fig-bridge

fig-bridge is a local MCP server that connects Claude Code to your own Figma Desktop through a Figma development plugin. It gives the agent pixel-identical renders, a compact layer tree with resolved overrides, Dev Mode CSS, variables and styles, and SVG exports, all as short text output meant to save agent context.

> fig-bridge is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by Figma, Inc. Figma is a trademark of Figma, Inc.

Portuguese setup guide: [docs/pt-BR/SETUP.md](docs/pt-BR/SETUP.md).

## Why

- **Renders come from Figma itself.** The plugin calls the official Figma Plugin API inside your own Figma Desktop, so you get a pixel-identical PNG, resolved component overrides, Dev Mode CSS and variables.
- **No REST API involved.** The plugin-based tools do not use the Figma REST API, so they do not consume REST API rate limits. No token is needed.
- **Compact output.** Text instead of JSON, size-capped previews, repeated identical calls collapse to one line, and full data goes to files instead of the conversation.

## Architecture

```
Claude Code ──stdio (MCP)──> server/index.mjs ──HTTP on 127.0.0.1:3790──> fig-bridge plugin in Figma Desktop
                              (a second Claude Code session becomes a follower and uses the same server)
```

The server is plain Node.js with no runtime dependencies. The plugin polls the server over HTTP (long-poll) on the local machine; the port comes from the configuration (default 3790).

## Intended use

fig-bridge is for extracting designs from files you are allowed to access and use, for your own development work.

- It respects Figma's permissions: it only reads what your account can already see in Figma.
- In view-only files, the plugin runs only through Dev Mode, which requires a Dev or Full seat.
- It never edits files. The plugin code only reads from the document.
- You are responsible for following Figma's terms and the rules of the organization that owns the file.

## Quickstart

**Requirements:** Node.js 18 or newer, [Claude Code](https://docs.claude.com/en/docs/claude-code/setup), and Figma Desktop. Development plugins do not run in the browser version of Figma.

Clone the repository:

```
git clone https://github.com/Pedroklg/fig-bridge.git
```

The installer copies the project to `~/.fig-bridge`, creates `~/.fig-bridge/.env` from `.env.example`, generates a per-install shared secret (`FIG_BRIDGE_SECRET`), builds the plugin with the configured port and secret, installs the two skills into `~/.claude/skills/`, and registers the MCP server with `claude mcp add fig-bridge -s user`. Options:

| Linux, WSL, macOS | Windows | Effect |
| --- | --- | --- |
| `--with-compare` | `-WithCompare` | Installs Playwright and Chromium for the optional fidelity tools |
| `--token` | `-Token` | Prompts for a Figma personal access token (optional, see [REST API tools](#rest-api-tools-optional)) |
| `--no-skill` | `-NoSkill` | Skips installing the skills |

### Windows (PowerShell)

```powershell
winget install OpenJS.NodeJS.LTS      # if Node.js is not installed yet
cd fig-bridge
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -WithCompare
```

In Figma Desktop: **Plugins → Development → Import plugin from manifest…** and pick `C:\Users\<user>\.fig-bridge\plugin\manifest.json`. The installer prints the exact path.

### WSL (Claude Code in WSL, Figma Desktop on Windows)

Inside WSL:

```bash
cd fig-bridge
bash scripts/install.sh --with-compare
```

In Figma Desktop on Windows, import the manifest from the WSL file system. The installer prints the exact path, which looks like:

```
\\wsl.localhost\<distro>\home\<user>\.fig-bridge\plugin\manifest.json
```

Tip: if the plugin stays on "Waiting for the server" while Claude Code is open, check `C:\Users\<user>\.wslconfig`:

```ini
[wsl2]
localhostForwarding=true
```

Then run `wsl --shutdown` in PowerShell and open your distribution again.

### Linux

```bash
cd fig-bridge
bash scripts/install.sh --with-compare
```

[figma-linux-next](https://github.com/arximus88/figma-linux-next) is a community client, not supported by Figma; use at your own discretion. Import the plugin from `~/.fig-bridge/plugin/manifest.json` if your client supports development plugins.

On macOS, the same `install.sh` should work with Figma Desktop (not tested in CI).

### Try it

1. In Figma Desktop, open your file and run **Plugins → Development → fig-bridge**. The plugin window shows "Waiting for the server" until Claude Code starts the server.
2. Start `claude` in your project folder. The plugin window changes to "Connected to fig-bridge".
3. Ask, for example:

   > Use fig-bridge: run status, list the frames on the current page, and export a PNG of the frame I select.

Outputs go to `figma-exports/` in the folder where Claude Code was opened.

## Tools

| Tool | What it does |
| --- | --- |
| `status` | Connection status, connected files, server role, output folder. Call first |
| `list_frames` | Pages and top-level frames/sections |
| `find_nodes` | Search nodes by name substring and/or type |
| `get_selection` | Nodes currently selected in Figma |
| `wait_for_selection` | Wait for the user to select a node, then return it |
| `export_png` | Render a node via Figma; saves a PNG at the requested scale and returns a scaled-down preview |
| `export_batch` | Export several PNGs straight to disk, without returning images |
| `export_svg` | SVG of a node (icons, vectors); saved to disk, inline only if small or `inline: true` |
| `get_tree` | Compact layer tree with resolved overrides: type, name, size, id, text, font, layout, colors, component |
| `get_css` | Dev Mode CSS (`getCSSAsync`) for the node and children; duplicate CSS becomes a reference |
| `get_tokens` | Local variables (by mode) and color, text and effect styles |
| `get_node_json` | Full REST-format JSON (`JSON_REST_V1`) exported by the plugin, saved to a file only |
| `snapshot` | Creates or updates `.figma/<file>/` in the project (see [Snapshot](#snapshot-figma)) |
| `rest_export_png` | Optional. PNG through the Figma REST API with your own token |
| `rest_get_nodes` | Optional. Node tree through the Figma REST API with your own token |

The two `rest_*` tools exist only when `FIGMA_TOKEN` is set. See [REST API tools](#rest-api-tools-optional).

## Skills

- `fig-bridge`: how the agent uses the tools to implement a screen or component and check fidelity.
- `figma-snapshot`: how the agent creates, updates and reads the local `.figma/` snapshot.

## Snapshot (`.figma/`)

A snapshot is a local copy of one Figma file, stored in `.figma/<file>/` in the project where you run it. The agent reads it during development without calling Figma again. It contains:

- `INDEX.md`: pages, sections and screens with id, size and folder. Start here.
- `screens/<page>/<section>/<screen>-<id>/` with `screen.png`, `tree.txt` and `css.txt` (and `node.json` with `--json`). Screens outside sections sit directly under `screens/<page>/`. Each section also gets an `_overview.png`.
- `tokens.md` and `tokens.json`: variables and styles used in the screens, those defined in the file, and the most frequent colors, fonts, radii and gaps observed.
- `components.md`: components used, variants and counts.
- `flows.md`: prototype navigation between screens, and component state changes listed separately.
- `icons/*.svg` with `--icons`.
- `manifest.json`: bookkeeping for incremental updates.

Create it from Claude Code ("take a snapshot of the Figma file in this project", tool `snapshot`) or from a terminal in the project root:

```bash
node ~/.fig-bridge/server/cli.mjs snapshot
```

On Windows: `node $HOME\.fig-bridge\server\cli.mjs snapshot`.

| Option | Effect |
| --- | --- |
| `--force` | Rebuild everything from scratch (default: only changed screens) |
| `--file <name>` | Figma file name, if more than one is connected |
| `--pages <a,b>` | Only pages whose name contains any of these terms (replaces the skip pattern) |
| `--scale <n>` | PNG scale (default `FIG_BRIDGE_SNAPSHOT_SCALE`, 2) |
| `--limit <n>` | Max screens to rebuild in this run (default: no limit) |
| `--json` | Save `node.json` per screen (large; only needed for `measure`) |
| `--icons` | Export used icons to `icons/*.svg` |
| `--skip <regex>` | Regex of page names to skip (default `FIG_BRIDGE_SKIP_PAGES`) |
| `--types <a,b>` | Node types treated as screens (default `FIG_BRIDGE_SCREEN_TYPES`, `FRAME,GROUP`) |

The CLI waits up to `FIG_BRIDGE_PLUGIN_WAIT_SEC` seconds (default 120) for the plugin to connect.

**Incremental behavior.** Each screen gets a content hash. A run rebuilds only screens whose hash changed (or whose snapshot format is outdated), removes screens deleted in Figma, and keeps the rest. A screen that fails does not stop the others; it is listed in `INDEX.md`.

**Limitations**

- The plugin must be open in that file. Figma runs one plugin at a time.
- The MCP tool rebuilds at most `FIG_BRIDGE_SNAPSHOT_LIMIT` screens per call (default 40). If the summary reports pending screens, call it again.
- Only top-level `FRAME` and `GROUP` nodes (and those directly inside a `SECTION`) — plus top-level `COMPONENT` and `INSTANCE` nodes whose smaller side is at least `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE` px (default 320; `0` disables) — are listed as screens by default; smaller components/instances and `COMPONENT_SET` nodes on the canvas are ignored. Pass `--types` (or `types` in the MCP tool) or set `FIG_BRIDGE_SCREEN_TYPES` to include them.
- Pages skipped by the name pattern and hidden frames are left out.
- CSS depth is limited (default `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH`, 2).
- Icons are detected by a size heuristic (component at most 64×64 px with no text).
- Only prototype actions that navigate to a node, go back, or open a URL become flows.
- `node.json` is large and off by default.

## Configuration

Configuration lives in `~/.fig-bridge/.env` (created from [.env.example](.env.example)). Environment variables override the file; a missing or empty value falls back to the default. Variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `FIGMA_TOKEN` | empty | Optional personal access token that enables the REST API tools |
| `FIG_BRIDGE_OUT` | `./figma-exports` in the current directory | Output directory for exported files |
| `FIG_BRIDGE_SECRET` | generated by the installer | Required shared secret for local HTTP requests (generated by the installer; do not share) |
| `FIG_BRIDGE_PORT` | `3790` | Local port. Changing it requires running the installer again and re-importing the plugin in Figma |
| `FIG_BRIDGE_HOST` | `127.0.0.1` | Loopback address the local server binds to (`127.0.0.1`, `localhost` or `::1` only; other values fall back to `127.0.0.1`) |
| `FIG_BRIDGE_PREVIEW_MAX` | `1200` | Largest side in px of image previews returned to the agent (saved files keep the requested scale) |
| `FIG_BRIDGE_MAX_TEXT` | `20000` | Max text characters returned per call (full output is saved to a file) |
| `FIG_BRIDGE_DEDUPE` | `1` | Return a short notice when an identical call did not change (`1` on, `0` off) |
| `FIG_BRIDGE_REST_CACHE_HOURS` | `24` | Cache duration in hours for REST API responses |
| `FIG_BRIDGE_TIMEOUT_MS` | `120000` | Command timeout waiting for the plugin, in ms |
| `FIG_BRIDGE_SKIP_PAGES` | `capa\|cover\|thumbnail\|descartad\|discard\|archiv\|deprecat\|lixeira\|trash\|rascunho\|draft\|wireframe\|bench\|refer[eê]nc\|inspira\|moodboard` | Case-insensitive regex of page names skipped by snapshot (the default includes Portuguese words; use `^$` to skip no page) |
| `FIG_BRIDGE_SCREEN_TYPES` | `FRAME,GROUP` | Comma-separated node types always treated as screens by snapshot (e.g. `FRAME,GROUP,COMPONENT,COMPONENT_SET,INSTANCE`) |
| `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE` | `320` | Minimum size in px of the smaller side for a top-level `COMPONENT` or `INSTANCE` to also count as a screen (`0` disables) |
| `FIG_BRIDGE_SNAPSHOT_SCALE` | `2` | Default PNG scale for snapshot |
| `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH` | `2` | Default CSS tree depth for snapshot |
| `FIG_BRIDGE_SNAPSHOT_LIMIT` | `40` | Max screens rebuilt per MCP snapshot call (the CLI has no limit unless `--limit` is passed) |
| `FIG_BRIDGE_PLUGIN_WAIT_SEC` | `120` | Seconds the CLI snapshot command waits for the plugin to connect |

The install location can be changed with `FIG_BRIDGE_HOME` (default `~/.fig-bridge`), and the `.env` path with `FIG_BRIDGE_ENV`.

The plugin is built with the configured port and secret. After changing `FIG_BRIDGE_PORT` or `FIG_BRIDGE_SECRET`, run the installer again and reopen (or re-import, for port changes) the plugin in Figma. After editing `.env`, restart Claude Code.

## REST API tools (optional)

`rest_export_png` and `rest_get_nodes` are available only when `FIGMA_TOKEN` is set. They are for when Figma Desktop is not open.

- The token is your own personal access token. In Figma: **Settings → Security → Personal access tokens**. Use the scope **File content: Read only** and a short expiry.
- It is stored only in your local `~/.fig-bridge/.env` and used only by these two tools.
- They call `api.figma.com` and respect the REST API rate limits. Responses are cached (`FIG_BRIDGE_REST_CACHE_HOURS`). On a 429 the call stops and reports the Retry-After wait. Nothing is retried automatically.

## Privacy & data

- Everything runs locally. The server binds to loopback only (`127.0.0.1`, `localhost` or `::1`; non-loopback `FIG_BRIDGE_HOST` values fall back to `127.0.0.1` with a warning).
- Local HTTP endpoints (except `/health` and `OPTIONS`) require a per-install shared secret (`FIG_BRIDGE_SECRET`, sent in `X-Fig-Bridge-Secret` and verified in constant time). The installer generates it in `~/.fig-bridge/.env` and embeds it in the built plugin; do not share either file.
- Every request must carry a loopback `Host` header (`127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`) and either no `Origin` header or `Origin: null` (the Figma plugin iframe's origin); any other `Origin` gets 403. Every endpoint except `/health` also requires the secret, so CORS headers alone grant nothing. This blocks cross-origin web pages and DNS rebinding. Request bodies are size-capped (1 MB on `/event` and `/rpc`; 512 MB on `/result`).
- Nothing is sent to third parties. The only outbound calls are the optional REST tools to `api.figma.com` with your token.
- Snapshots and exports stay on your machine.
- The token is optional, local, and used only for the REST tools.
- Do not commit `.figma/` or `figma-exports/`: they may contain confidential designs. The snapshot adds `.figma/` to the project's `.gitignore` automatically when the project is a git repository. Add `figma-exports/` yourself.

## Measuring fidelity

Installed with `--with-compare` / `-WithCompare` (Playwright + Chromium). These tools are optional.

```bash
# 1. Save the node JSON with the get_node_json tool (writes figma-exports/<id>-rest.json)
# 2. Compare text positions, sizes and colors with the rendered page; prints only differences
node ~/.fig-bridge/tools/measure.mjs --figma figma-exports/<id>-rest.json --page http://localhost:5173/route --root '<selector>'

# Optional image check
node ~/.fig-bridge/tools/render-html.mjs <page.html|http://localhost:port/route> render.png '<selector>' 2
node ~/.fig-bridge/tools/compare.mjs figma-exports/<id>@2x.png render.png
```

`measure.mjs` accepts `--threshold <px>` (default 2), `--viewport <WxH>` (default 1440x900) and `--json`. `compare.mjs` prints the pixel difference and SSIM, and writes a side-by-side image.

## Update / uninstall

- **Update:** `git pull`, then run the installer again. `.env` is kept. Close and reopen the plugin in Figma to load the new code.
- **Uninstall:**

  ```bash
  claude mcp remove fig-bridge -s user
  rm -rf ~/.fig-bridge ~/.claude/skills/fig-bridge ~/.claude/skills/figma-snapshot
  ```

  In Figma, remove the plugin under **Plugins → Manage plugins → Development**.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Plugin stays on "Waiting for the server" | Start `claude` (it starts the server) and check `claude mcp list`. On WSL, check `localhostForwarding` as described above |
| `status` says "no Figma file connected…" | Open the file in Figma Desktop, run **Plugins → Development → fig-bridge**, and keep its window open |
| Plugin or follower gets `401` (unauthorized), or `status` says `FIG_BRIDGE_SECRET is not set` | Run the installer again, restart Claude Code, and close and reopen the plugin in Figma |
| A tool says several files are connected | Pass `file` with the file name, or close the plugin in the other files |
| "port … is used by another program" | Free the port, or set `FIG_BRIDGE_PORT` in `.env`, run the installer again and re-import the plugin |
| Plugin does not pick up new code | Close and reopen the plugin; if that fails, re-import the manifest |
| Plugin is not available in a view-only file | Switch to Dev Mode (Dev or Full seat) and run it there |
| Snapshot keeps waiting for the plugin | Open (or reopen) the fig-bridge plugin in the file within `FIG_BRIDGE_PLUGIN_WAIT_SEC` seconds |
| `tree.txt` shows `⚠ component set has errors in Figma` | The component set has an error in Figma itself. The screen is still produced, without that instance's props. Fix the component in Figma |
| `rest_*` returns 429 | The REST API rate limit was reached. The error says when to retry; wait until then |

## Development

```bash
node test/run-tests.mjs
```

The tests run against a simulated Figma on a free port. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

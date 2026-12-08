# fig-bridge

Local MCP server that connects Claude Code to your Figma Desktop file through a development plugin.
It provides pixel-identical renders, a compact layer tree, Dev Mode CSS, tokens, SVG exports, and a local `.figma/` snapshot.

> fig-bridge is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by Figma, Inc. Figma is a trademark of Figma, Inc.

Docs: [Install](docs/install.md) · [Configuration](docs/configuration.md) · [Open (Linux)](docs/open.md) · [Snapshot](docs/snapshot.md) · [Security](docs/security.md) · [Fidelity](docs/fidelity.md) · [Troubleshooting](docs/troubleshooting.md) · [Portuguese guide](docs/pt-BR/SETUP.md)

## Why

- **Renders come from Figma itself.** The plugin calls the official Figma Plugin API inside Figma Desktop for pixel-identical PNGs, resolved overrides, Dev Mode CSS, and variables.
- **No REST API involved.** Plugin tools do not call the Figma REST API, consume no REST rate limits, and require no token.
- **Compact output.** Short text instead of JSON, size-capped previews, deduplicated repeat calls, and full data saved to disk.

## Intended use

Extract designs only from files you are allowed to access and use, for your own development work:

- Respects Figma permissions (reads only what your account can already see).
- In view-only files, the plugin runs only in Dev Mode (requires a Dev or Full seat).
- Never edits files; the plugin only reads from the document.
- You are responsible for following Figma's terms and the file owner's organization rules.

## Install

**Requirements:** Node.js 18+, [Claude Code](https://docs.claude.com/en/docs/claude-code/setup), and Figma Desktop (dev plugins do not run in browser Figma).

```bash
git clone https://github.com/Pedroklg/fig-bridge.git
```

Windows (PowerShell):

```powershell
cd fig-bridge
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -WithCompare
```

Linux / macOS / WSL:

```bash
cd fig-bridge
bash scripts/install.sh --with-compare
```

Import the manifest the installer prints in Figma Desktop: **Plugins → Development → Import plugin from manifest…**. Optional flags: `--with-compare` / `-WithCompare` (fidelity tools), `--token` / `-Token` (REST token), `--no-skill` / `-NoSkill` (skip skills), `--plugin-dir <path>` (Linux/macOS plugin folder) — see [docs/install.md](docs/install.md) for WSL/Linux/macOS details, `FIG_BRIDGE_HOME`, update, and uninstall.

[figma-linux-next](https://github.com/arximus88/figma-linux-next) is a community client, not supported by Figma; use at your own discretion.

## Use

1. In Figma Desktop, open your file and run **Plugins → Development → fig-bridge**.
2. Start `claude` in your project folder; the plugin changes to **Connected to fig-bridge** (outputs go to `figma-exports/`).
3. Ask: `Use fig-bridge: run status, list the frames on the current page, and export a PNG of the frame I select.`

- Local snapshot (MCP): run the `snapshot` tool in Claude Code to save `.figma/<file>/` ([docs/snapshot.md](docs/snapshot.md)).
- Local snapshot (CLI): run `node ~/.fig-bridge/server/cli.mjs snapshot` from your project root ([docs/snapshot.md](docs/snapshot.md)).
- Open link and start plugin automatically (Linux + `figma-linux-next`): run `node ~/.fig-bridge/server/cli.mjs open <url> [--snapshot]` or ask Claude (`open_file`) ([docs/open.md](docs/open.md)).

## Tools

| Tool | What it does |
| --- | --- |
| `status` | Connection status, connected files, server role, output folder |
| `list_frames` | Pages and top-level frames and sections |
| `find_nodes` | Search nodes by name substring or type |
| `get_selection` | Nodes currently selected in Figma |
| `wait_for_selection` | Wait for user selection, then return it |
| `export_png` | Render PNG to disk and return downscaled preview |
| `export_batch` | Export multiple PNGs straight to disk |
| `export_svg` | Save node SVG to disk (or inline) |
| `get_tree` | Compact layer tree with resolved overrides and styles |
| `get_css` | Dev Mode CSS with deduplicated repeated blocks |
| `get_tokens` | Local variables by mode and file styles |
| `get_node_json` | Full node JSON saved to disk |
| `snapshot` | Create or update `.figma/<file>/` ([docs](docs/snapshot.md)) |
| `open_file` | Open a Figma link and start the plugin in `figma-linux-next` (Linux only; [docs](docs/open.md)) |
| `rest_export_png` | Optional PNG via REST API ([requires token](docs/security.md#rest-api-tools-optional)) |
| `rest_get_nodes` | Optional node tree via REST API ([requires token](docs/security.md#rest-api-tools-optional)) |

## Configuration

Settings live in `~/.fig-bridge/config.json` (created empty by the installer; see [config.example.json](config.example.json) for every key and its default), while secrets (`FIG_BRIDGE_SECRET` and `FIGMA_TOKEN`) live in `~/.fig-bridge/.env` (created from [.env.example](.env.example)). Missing values fall back to defaults, and environment variables override the files. Run `node ~/.fig-bridge/server/cli.mjs config` to inspect the active settings and sources — see [docs/configuration.md](docs/configuration.md) for the full table. Restart Claude Code after editing; after changing `"port"` in `config.json` or `FIG_BRIDGE_SECRET` in `.env`, run the installer again and reopen (or re-import, for port changes) the plugin.

## Privacy & security

- Runs locally and binds to loopback only (`127.0.0.1`, `localhost`, or `::1`).
- Local HTTP requests require a per-install secret plus `Host` and `Origin` checks (details in [docs/security.md](docs/security.md)).
- Nothing is sent to third parties except optional REST tools using your own token, which respect REST rate limits.
- Do not commit `.figma/` or `figma-exports/` (`snapshot` adds `.figma/` to `.gitignore`).

## Development

Run `node test/run-tests.mjs` (runs against a simulated Figma on a free port). See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

# Configuration

[Back to README](../README.md)

Preferences live in `config.json` and secrets live in `.env`, both inside the install home (`~/.fig-bridge` on Linux/macOS/WSL, `C:\Users\<user>\.fig-bridge` on Windows).

## Files

| File | Default path | What belongs there |
| --- | --- | --- |
| `config.json` | `~/.fig-bridge/config.json` | Preferences (`port`, `out`, `snapshot`, `open`, etc.) |
| `.env` | `~/.fig-bridge/.env` | Secrets only (`FIG_BRIDGE_SECRET`, `FIGMA_TOKEN`) |

Any other `FIG_BRIDGE_*` key found in `.env` is ignored with a warning on stderr; move custom preferences to `config.json`. Keep both files outside any repository and never commit them.

If `config.json` is missing, all defaults are used. If `config.json` has invalid JSON or a non-object root, the server logs a warning and uses defaults without crashing; unknown keys and invalid values also log warnings and fall back to defaults.

After editing `config.json` or `.env`, restart Claude Code. After changing `"port"` in `config.json`, run the installer again and re-import the plugin in Figma; after rotating `FIG_BRIDGE_SECRET` in `.env`, run the installer again and reopen the plugin in Figma.

## Precedence

- **Preferences:** process environment variable (`FIG_BRIDGE_*`) > `config.json` > default.
- **Secrets:** process environment variable > `.env` > unset.

Empty or whitespace-only environment variables are treated as unset, so they do not override `config.json` or `.env`.

### Path overrides (environment variables only)

Because these variables locate the files themselves, set them in your shell or MCP environment (not inside `config.json` or `.env`):

| Env var | Default | Meaning |
| --- | --- | --- |
| `FIG_BRIDGE_HOME` | `~/.fig-bridge` | Install directory used by the installers, server, and CLI |
| `FIG_BRIDGE_CONFIG` | `$FIG_BRIDGE_HOME/config.json` | Overrides the `config.json` path read at runtime |
| `FIG_BRIDGE_ENV` | `$FIG_BRIDGE_HOME/.env` | Overrides the `.env` path read at runtime |

## Settings (`config.json`)

| `config.json` key | Env var | Default | Meaning |
| --- | --- | --- | --- |
| `port` | `FIG_BRIDGE_PORT` | `3790` | Local HTTP port (`1`–`65535`). Changing it requires running the installer again and re-importing the plugin in Figma. |
| `host` | `FIG_BRIDGE_HOST` | `"127.0.0.1"` | Loopback address for the local server (`127.0.0.1`, `localhost`, or `::1` only; other values fall back to `127.0.0.1`). |
| `out` | `FIG_BRIDGE_OUT` | `"./figma-exports"` | Output directory for exported files (relative to the folder where Claude Code or the CLI runs). |
| `timeoutMs` | `FIG_BRIDGE_TIMEOUT_MS` | `120000` | Command timeout waiting for the plugin, in ms (`> 0`). Raise this for very large Figma files. |
| `maxText` | `FIG_BRIDGE_MAX_TEXT` | `20000` | Max text characters returned per call (`>= 0`; full output is saved to a file). |
| `previewMax` | `FIG_BRIDGE_PREVIEW_MAX` | `1200` | Largest side in px for image previews returned to the agent (`>= 0`; saved files keep the requested scale). |
| `dedupe` | `FIG_BRIDGE_DEDUPE` | `true` | Return a short notice when an identical call did not change (boolean; `"0"` = `false` in `FIG_BRIDGE_DEDUPE`). |
| `restCacheHours` | `FIG_BRIDGE_REST_CACHE_HOURS` | `24` | Cache duration in hours for REST API responses (`>= 0`). |
| `snapshot.scale` | `FIG_BRIDGE_SNAPSHOT_SCALE` | `2` | Default PNG scale for snapshot (`> 0`; use `1` for smaller files). |
| `snapshot.cssDepth` | `FIG_BRIDGE_SNAPSHOT_CSS_DEPTH` | `4` | Default CSS tree depth for snapshot (integer `>= 0`). |
| `snapshot.limit` | `FIG_BRIDGE_SNAPSHOT_LIMIT` | `40` | Max screens rebuilt per MCP `snapshot` call (`>= 0`; `0` = list only; CLI has no limit unless `--limit` is passed). |
| `snapshot.screenTypes` | `FIG_BRIDGE_SCREEN_TYPES` | `["FRAME", "GROUP"]` | Node types always treated as screens by snapshot (array of strings or comma-separated string, e.g. `["FRAME", "GROUP", "COMPONENT"]`). |
| `snapshot.componentMinSize` | `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE` | `320` | Minimum size in px of the smaller side for a top-level `COMPONENT` or `INSTANCE` to also count as a screen (`>= 0`; `0` disables). |
| `snapshot.skipPages` | `FIG_BRIDGE_SKIP_PAGES` | `"capa\|cover\|thumbnail\|descartad\|discard\|archiv\|deprecat\|lixeira\|trash\|rascunho\|draft\|wireframe\|bench\|refer[eê]nc\|inspira\|moodboard"` | Case-insensitive regex string of page names skipped by snapshot. Use `"^$"` to skip no page. |
| `snapshot.pluginWaitSec` | `FIG_BRIDGE_PLUGIN_WAIT_SEC` | `120` | Seconds the CLI `snapshot` command waits for the plugin to connect (`> 0`). |
| `open.app` | `FIG_BRIDGE_FIGMA_APP` | `"figma-linux-next"` | Binary name or path for `figma-linux-next` (`open` command, Linux). |
| `open.args` | `FIG_BRIDGE_FIGMA_ARGS` | `[]` | Extra arguments for `figma-linux-next` (array of strings or space-separated string; on WSL, `["--ignore-gpu-blocklist"]` fixes "trouble with WebGL"; set `GALLIUM_DRIVER=d3d12` in the shell environment, not here). |
| `open.timeoutSec` | `FIG_BRIDGE_OPEN_TIMEOUT_SEC` | `90` | Seconds to wait for the Figma file tab and editor canvas to load before starting the plugin (`> 0`). |
| `open.userDataDir` | `FIG_BRIDGE_FIGMA_USER_DATA_DIR` | `null` | Override `figma-linux-next` user data directory (auto-detected for snap, flatpak, and native installs when `null`). |
| `open.duplicate` | `FIG_BRIDGE_OPEN_DUPLICATE` | `"auto"` | Duplicate view-only files to drafts (`"auto"` = only when view-only and `devMode` is unset, `true` = always work on a copy, `false` = never). |
| `open.duplicateTeam` | `FIG_BRIDGE_OPEN_DUPLICATE_TEAM` | `null` | Team to pick when Figma asks "Where do you want your duplicate?" and lists several teams. Matched by name, ignoring case (exact name first, then a unique partial match). With a single destination it is picked automatically. |

## Secrets (`.env`)

| `.env` / Env var | Default | Meaning |
| --- | --- | --- |
| `FIG_BRIDGE_SECRET` | generated by installer | Shared secret required on local HTTP requests. Do not share. To rotate it, delete the `FIG_BRIDGE_SECRET=...` line in `.env`, run the installer again, and reopen the plugin in Figma. |
| `FIGMA_TOKEN` | unset | Optional personal access token enabling `rest_export_png` and `rest_get_nodes` (recommended scope: `File content: Read only`, with a short expiry). |

## Sample `config.json`

The installer creates `~/.fig-bridge/config.json` as `{}`, so every default applies, and never overwrites it on later runs. [config.example.json](../config.example.json) lists every key with its default; copy only the keys you want to change. A top-level `"$comment"` key is allowed and ignored.

A typical file:

```json
{
  "port": 3790,
  "out": "./figma-exports",
  "dedupe": true,
  "snapshot": {
    "scale": 1,
    "screenTypes": ["FRAME", "GROUP", "COMPONENT"],
    "componentMinSize": 320,
    "skipPages": "^$"
  },
  "open": {
    "args": ["--ignore-gpu-blocklist"]
  }
}
```

## Inspecting active config (`config` command)

Print the file paths used, each setting's effective value, and where it came from (`env`, `config.json`, `.env`, or `default`):

Linux / macOS / WSL:

```bash
node ~/.fig-bridge/server/cli.mjs config
```

Windows (PowerShell):

```powershell
node $HOME\.fig-bridge\server\cli.mjs config
```

Secrets are always printed as `set` or `not set` and never reveal their values.

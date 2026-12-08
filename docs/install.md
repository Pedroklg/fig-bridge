# Install

[Back to README](../README.md)

**Requirements:** Node.js 18 or newer, [Claude Code](https://docs.claude.com/en/docs/claude-code/setup), and Figma Desktop. Development plugins do not run in the browser version of Figma. In view-only files, the plugin runs only through Dev Mode (requires a Dev or Full seat).

Clone the repository:

```bash
git clone https://github.com/Pedroklg/fig-bridge.git
```

## Platforms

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

Under WSL, the installer prints two manifest paths at the end:

- **Figma Desktop on Windows:** `\\wsl.localhost\<distro>\home\<user>\.fig-bridge\plugin\manifest.json`
- **Figma client inside Linux/WSL:** `/home/<user>/.fig-bridge/plugin/manifest.json`

Import the path that matches where your Figma client runs.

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

[figma-linux-next](https://github.com/arximus88/figma-linux-next) is a community client, not supported by Figma; use at your own discretion. Import the manifest path the installer prints. With the snap build, that is `~/fig-bridge-plugin/manifest.json`, because the snap cannot read hidden folders such as `~/.fig-bridge` (see [troubleshooting](troubleshooting.md)); otherwise it is `~/.fig-bridge/plugin/manifest.json`.

### macOS

On macOS, the same `install.sh` should work with Figma Desktop (not tested in CI).

## Installer options

| Linux, WSL, macOS | Windows | Effect |
| --- | --- | --- |
| `--with-compare` | `-WithCompare` | Installs Playwright and Chromium for the optional [fidelity tools](fidelity.md) |
| `--token` | `-Token` | Prompts for a Figma personal access token (optional, see [REST API tools](security.md#rest-api-tools-optional)) |
| `--no-skill` | `-NoSkill` | Skips installing the skills |
| `--plugin-dir <path>` | — | Builds the plugin in this folder instead of the default. With the figma-linux-next snap, a path inside a hidden folder of your home is refused |

## What the installer does

1. Copies `server/` and `tools/` to `~/.fig-bridge`.
2. Creates `~/.fig-bridge/.env` from [.env.example](../.env.example) and `~/.fig-bridge/config.json` (`{}`) if missing, keeping any existing files.
3. Generates a per-install shared secret (`FIG_BRIDGE_SECRET`) in `.env` if unset.
4. Builds the plugin with the configured port and secret, replacing the previous build, in `~/.fig-bridge/plugin/`. When figma-linux-next is a snap, it builds in `~/fig-bridge-plugin/` instead, or in `--plugin-dir`.
5. Installs the two skills into `~/.claude/skills/`:
   - `fig-bridge`: how the agent uses the tools to implement a screen or component and check fidelity.
   - `figma-snapshot`: how the agent creates, updates and reads the local `.figma/` snapshot.
6. Registers the MCP server with `claude mcp add fig-bridge -s user`.

## Architecture

```
Claude Code ──stdio (MCP)──> server/index.mjs ──HTTP on 127.0.0.1:3790──> fig-bridge plugin in Figma Desktop
                              (a second Claude Code session becomes a follower and uses the same server)
```

The server is plain Node.js with no runtime dependencies. The plugin polls the server over HTTP (long-poll) on the local machine; the port comes from [configuration](configuration.md) (default `3790`). Outputs go to `figma-exports/` in the folder where Claude Code was opened (configurable via `"out"` in `config.json` or `FIG_BRIDGE_OUT`).

## Custom paths (`FIG_BRIDGE_HOME`, `FIG_BRIDGE_CONFIG`, and `FIG_BRIDGE_ENV`)

Because these variables locate the installation and config files themselves, set them in your shell or MCP environment rather than inside `config.json` or `.env`:

- `FIG_BRIDGE_HOME` (default `~/.fig-bridge`): overrides the install directory used by the installers, server, and CLI.
- `FIG_BRIDGE_CONFIG` (default `$FIG_BRIDGE_HOME/config.json`): overrides the `config.json` path read by the server and CLI at runtime.
- `FIG_BRIDGE_ENV` (default `$FIG_BRIDGE_HOME/.env`): overrides the `.env` file path read by the server and CLI at runtime.

See [configuration](configuration.md) for all settings and defaults.

## Update and uninstall

- **Update:** `git pull`, then run the installer again. Both `.env` and `config.json` are kept. Close and reopen the plugin in Figma to load the new code (or re-import the manifest if `"port"` changed).
- **Uninstall:**

  ```bash
  claude mcp remove fig-bridge -s user
  rm -rf ~/.fig-bridge ~/.claude/skills/fig-bridge ~/.claude/skills/figma-snapshot
  ```

  If the installer built the plugin outside `~/.fig-bridge` (snap install or `--plugin-dir`), also remove that folder, e.g. `rm -rf ~/fig-bridge-plugin`. In Figma, remove the plugin under **Plugins → Manage plugins → Development**.

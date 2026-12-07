# Open a Figma file automatically (Linux)

[Back to README](../README.md)

The `open` CLI command and `open_file` MCP tool automate opening a Figma link in [figma-linux-next](https://github.com/arximus88/figma-linux-next), launching the `fig-bridge` development plugin through Quick Actions, waiting until the plugin connects to the local `fig-bridge` server, and optionally running `snapshot`.

On Windows and macOS, open the link in Figma Desktop and run the plugin manually.

## Requirements

- **Linux** (native Linux or WSL) with [figma-linux-next](https://github.com/arximus88/figma-linux-next) installed (community client, not supported by Figma).
- **Node.js 22 or newer** (uses the built-in `WebSocket` client).
- **Logged in once:** open `figma-linux-next` manually and sign in to your Figma account. Login is never automated; if `figma-linux-next` shows the `/login` page, `open` stops and asks you to log in first.
- **Plugin imported once:** import `fig-bridge` from the Linux manifest path (`/home/<user>/.fig-bridge/plugin/manifest.json`) via **Plugins → Development → Import plugin from manifest…**.

## Usage

### CLI

Open a file and start the plugin:

```bash
node ~/.fig-bridge/server/cli.mjs open "https://www.figma.com/design/<fileKey>/<name>"
```

Without `--snapshot`, the CLI prints `connected: <file>` and exits `0`. When Claude Code later calls an MCP tool, its server takes over as leader and the plugin reconnects by itself.

Open a file and immediately take a snapshot (any [snapshot option](snapshot.md#options) can be appended):

```bash
node ~/.fig-bridge/server/cli.mjs open "https://www.figma.com/design/<fileKey>/<name>" --snapshot --icons
```

Restart an already-running `figma-linux-next` instance that was started without remote debugging, or switch to Dev Mode first for a view-only file:

```bash
node ~/.fig-bridge/server/cli.mjs open "https://www.figma.com/design/<fileKey>/<name>" --restart --dev-mode
```

### Claude Code (`open_file` tool)

On Linux, the MCP server registers `open_file` (`{ url, restart?, devMode? }`). Ask Claude:

> Open `https://www.figma.com/design/<fileKey>/<name>` with fig-bridge and inspect the home screen.

Claude should ask before passing `restart: true`, since restarting closes and relaunches `figma-linux-next`.

## Options and behavior

- **`--restart` / `restart: true`:** `figma-linux-next` enforces a single-instance lock, so remote debugging cannot be attached to an instance that was started without it. `open` checks both `/proc` and `<userData>/SingletonLock` (covering wrapper scripts and AppImages). Without `--restart`, `open` refuses and tells you to close the app or pass `--restart`. With `--restart`, `open` sends `SIGTERM` (waiting up to 10 s) and relaunches the app with `--remote-debugging-port=0`; `figma-linux-next` restores your open tabs. If the launched process exits immediately with a non-zero status, `open` fails right away instead of waiting 30 s.
- **`--dev-mode` / `devMode: true`:** sends `Shift+D` once on the first attempt before Quick Actions so the plugin can run in Dev Mode on view-only files (requires a Dev or Full seat).
- **`/proto/` links:** prototype player links (`/proto/<key>/...`) do not run plugins. `open` converts them to `/design/<key>/...` (preserving query parameters such as `node-id`, including instance IDs) and prints a notice. `/board/`, `/slides/`, and other non-design link types are refused.
- **`-h`, `--help`:** prints CLI usage and exits `0` (invoking `cli.mjs` with no subcommand, unknown flags, or missing option values exits `1`). Supports `--flag=value` syntax as well as `--flag value`.
- **Configuration (`~/.fig-bridge/config.json`):**
  - `open.app` — binary name or path (default `"figma-linux-next"`).
  - `open.args` — extra arguments as an array of strings or space-separated string (default `[]`).
  - `open.timeoutSec` — seconds to wait for the file tab and canvas to load (default `90`).
  - `snapshot.pluginWaitSec` — seconds to wait for the plugin to connect to the server (default `120`).

## Security

Chrome DevTools Protocol (CDP) gives full control of the logged-in `figma-linux-next` session (cookies, DOM, keyboard input, and JavaScript evaluation) to any local process running as the same OS user.

- `open` binds CDP only on `127.0.0.1` using a random ephemeral port (`--remote-debugging-port=0`), and only when `open` launches the app. Do not turn on permanent CDP in `figma-linux-next` settings.
- Close `figma-linux-next` when you are done to end the CDP session.

## Compliance and intended use

- `open` only automates your own logged-in app session: it opens a Figma link and starts the `fig-bridge` plugin through Quick Actions.
- It does not bypass Figma permissions: view-only files still require Dev Mode with a Dev or Full seat.
- It never duplicates files to drafts, changes permissions, or edits designs.

## WSL notes

- **WebGL warning ("trouble with WebGL"):** set `"open": { "args": ["--ignore-gpu-blocklist"] }` in `~/.fig-bridge/config.json` (or `FIG_BRIDGE_FIGMA_ARGS=--ignore-gpu-blocklist` in your environment).
- **GPU acceleration (D3D12):** set `GALLIUM_DRIVER=d3d12` in your shell environment (not in `open.args`).
- **One-time login callback:** WSL's `xdg-open` forwards links to Windows, which can send OAuth login callbacks to Windows apps instead of `figma-linux-next`. Launch `figma-linux-next` with `XDG_CURRENT_DESKTOP=X-Generic` during login if needed.

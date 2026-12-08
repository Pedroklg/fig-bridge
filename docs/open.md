# Open a Figma file automatically (Linux)

[Back to README](../README.md)

The `open` CLI command and `open_file` MCP tool automate opening a Figma link in [figma-linux-next](https://github.com/arximus88/figma-linux-next), launching the `fig-bridge` development plugin through Quick Actions, waiting until the plugin connects to the local `fig-bridge` server, and optionally running `snapshot`.

On Windows and macOS, open the link in Figma Desktop and run the plugin manually.

## Requirements

- **Linux** (native Linux or WSL) with [figma-linux-next](https://github.com/arximus88/figma-linux-next) installed (community client, not supported by Figma; native, snap, and flatpak installs are supported).
- **Node.js 22 or newer** (uses the built-in `WebSocket` client).
- **Logged in once:** open `figma-linux-next` manually and sign in to your Figma account. Login is never automated; if `figma-linux-next` shows the `/login` page, `open` stops and asks you to log in first.
- **Plugin imported once:** import `fig-bridge` from the Linux manifest path the installer prints (`~/.fig-bridge/plugin/manifest.json`, or `~/fig-bridge-plugin/manifest.json` for the snap) via **Plugins → Development → Import plugin from manifest…**.

## Usage

### CLI

Open a file and start the plugin:

```bash
node ~/.fig-bridge/server/cli.mjs open "https://www.figma.com/design/<fileKey>/<name>"
```

Without `--snapshot`, the CLI prints `connected: <file>` (plus `copy: <url>` if duplicated) and exits `0`. When Claude Code later calls an MCP tool, its server takes over as leader and the plugin reconnects by itself.

Open several links in one command (links to the same file key are grouped and opened once, processed sequentially, and `--snapshot` runs per file):

```bash
node ~/.fig-bridge/server/cli.mjs open "<url1>" "<url2>" "<url3>" --snapshot
```

Open a file and immediately take a snapshot (any [snapshot option](snapshot.md#options) can be appended):

```bash
node ~/.fig-bridge/server/cli.mjs open "https://www.figma.com/design/<fileKey>/<name>" --snapshot --icons
```

Restart an already-running `figma-linux-next` instance that was started without remote debugging, or switch to Dev Mode first for a view-only file:

```bash
node ~/.fig-bridge/server/cli.mjs open "https://www.figma.com/design/<fileKey>/<name>" --restart --dev-mode
```

### Claude Code (`open_file` tool)

On Linux, the MCP server registers `open_file` (`{ url, restart?, devMode?, duplicate?, freshCopy? }`). It opens one link per call; for multiple links, call `open_file` once per link. Ask Claude:

> Open `https://www.figma.com/design/<fileKey>/<name>` with fig-bridge and inspect the home screen.

Claude should ask before passing `restart: true`, since restarting closes and relaunches `figma-linux-next`.

## Options and behavior

- **`--restart` / `restart: true`:** `figma-linux-next` enforces a single-instance lock, so remote debugging cannot be attached to an instance that was started without it. `open` checks both `/proc` (including snap wrapper processes under `/snap/figma-linux-next/`) and `<userData>/SingletonLock`. Without `--restart`, `open` refuses and tells you to close the app or pass `--restart`. With `--restart`, `open` sends `SIGTERM` (waiting up to 10 s) and relaunches the app with `--remote-debugging-port=0`; `figma-linux-next` restores your open tabs. If the launched process exits immediately with a non-zero status, `open` fails right away instead of waiting 30 s.
- **`--dev-mode` / `devMode: true`:** sends `Shift+D` once on the first attempt before Quick Actions so the plugin can run in Dev Mode on view-only files (requires a Dev or Full seat).
- **`--duplicate` / `--no-duplicate` / `duplicate`:** controls duplicating view-only files via Figma's built-in Quick Actions command **"Duplicate to your drafts"**:
  - `"auto"` (default): duplicates only when the file is view-only and `--dev-mode` / `devMode` is not set (waits up to 10 s for the toolbar to show either a viewer marker such as "Ask to edit" or the editing tools; if the plugin then does not connect within ~10 s, it checks once more before retrying the plugin on the original).
  - `true` (`--duplicate`): always opens/creates a draft copy.
  - `false` (`--no-duplicate`): never duplicates.
  - If your account belongs to teams, Figma may ask **"Where do you want your duplicate?"** after the command. With one destination, `open` clicks it, and it handles a second level (for example drafts or a project) the same way. With several teams, it picks the one named in `open.duplicateTeam`; without that setting it closes the dialog and fails, listing the destination names. On any failure the dialog is closed so Figma is not left blocked, and the error says which dialog and options were on screen.
  - Keeps the original `node-id` in the returned/reopened copy link and records the mapping `originalKey -> { copyKey, copyUrl, createdAt, originalName }` atomically in `~/.fig-bridge/copies.json`. Later `open` runs for the same original file reopen the recorded copy instead of duplicating again and print its age. Pass `--fresh-copy` (`freshCopy: true`) to duplicate again and update `copies.json`.
  - When `snapshot` runs on a recorded copy, it uses the original file name for `.figma/<name>/` and writes the original key/link in `INDEX.md`.
- **Several links (`open <url> [url…]`):** groups links by file key (one open per file), processes files sequentially, continues if one fails, prints a per-file summary (`ok`, `copy: ...`, or `error`), and exits non-zero if any failed. With `--snapshot`, each snapshot targets the exact plugin client ID that connected for that tab so files with the same name do not collide.
- **`/proto/` links:** prototype player links (`/proto/<key>/...`) do not run plugins. `open` converts them to `/design/<key>/...` (preserving query parameters such as `node-id`, including instance IDs) and prints a notice. `/board/`, `/slides/`, and other non-design link types are refused.
- **`-h`, `--help`:** prints CLI usage and exits `0` (invoking `cli.mjs` with no subcommand, unknown flags, or missing option values exits `1`). Supports `--flag=value` syntax as well as `--flag value`.
- **User data directory detection (`open.userDataDir`):** resolved in order:
  1. `open.userDataDir` in `config.json` / `FIG_BRIDGE_FIGMA_USER_DATA_DIR`;
  2. `--user-data-dir=` in `/proc/<pid>/cmdline` of a running `figma-linux-next` process;
  3. install type from the binary or running exe: snap (`/snap/...` → `~/snap/figma-linux-next/current/.config/figma-linux-next`), flatpak (`/var/lib/flatpak/` or `~/.local/share/flatpak/` → `~/.var/app/<app-id>/config/figma-linux-next`), otherwise `$XDG_CONFIG_HOME/figma-linux-next` or `~/.config/figma-linux-next`;
  4. last resort: every candidate directory, picking the first with a recent `DevToolsActivePort` (validated against `GET /json/version`). On timeout, the error lists all paths checked.
- **Configuration (`~/.fig-bridge/config.json`):**
  - `open.app` — binary name or path (default `"figma-linux-next"`).
  - `open.args` — extra arguments as an array of strings or space-separated string (default `[]`).
  - `open.timeoutSec` — seconds to wait for the file tab and canvas to load (default `90`).
  - `open.userDataDir` — explicit user data directory override (default `null`).
  - `open.duplicate` — `"auto"`, `true`, or `false` (default `"auto"`).
  - `open.duplicateTeam` — team to pick in Figma's "Where do you want your duplicate?" dialog when it lists several (default `null`).
  - `snapshot.pluginWaitSec` — seconds to wait for the plugin to connect to the server (default `120`).

## Security

Chrome DevTools Protocol (CDP) gives full control of the logged-in `figma-linux-next` session (cookies, DOM, keyboard input, and JavaScript evaluation) to any local process running as the same OS user.

- `open` binds CDP only on `127.0.0.1` using a random ephemeral port (`--remote-debugging-port=0`), and only when `open` launches the app. Do not turn on permanent CDP in `figma-linux-next` settings.
- Close `figma-linux-next` when you are done to end the CDP session.

## Compliance and intended use

- `open` only automates your own logged-in app session: it opens a Figma link, optionally triggers Figma's own **"Duplicate to your drafts"** action, and starts the `fig-bridge` plugin through Quick Actions.
- **Permissions are always respected:** Figma offers "Duplicate to your drafts" to viewers only when the file owner allows copying. If the command is unavailable or disabled, `open` fails with a clear message and never attempts any workaround around missing permissions, never changes permissions, and never deletes files in Figma (view-only files without copy access still require Dev Mode with a Dev or Full seat).

## WSL notes

- **WebGL warning ("trouble with WebGL"):** set `"open": { "args": ["--ignore-gpu-blocklist"] }` in `~/.fig-bridge/config.json` (or `FIG_BRIDGE_FIGMA_ARGS=--ignore-gpu-blocklist` in your environment).
- **GPU acceleration (D3D12):** set `GALLIUM_DRIVER=d3d12` in your shell environment (not in `open.args`).
- **One-time login callback:** WSL's `xdg-open` forwards links to Windows, which can send OAuth login callbacks to Windows apps instead of `figma-linux-next`. Launch `figma-linux-next` with `XDG_CURRENT_DESKTOP=X-Generic` during login if needed.

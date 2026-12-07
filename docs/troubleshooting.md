# Troubleshooting

[Back to README](../README.md)

| Symptom | What to do |
| --- | --- |
| Plugin stays on "Waiting for the server" | Start `claude` (it starts the server) and check `claude mcp list`. On WSL, check `localhostForwarding` in [install.md](install.md#wsl-claude-code-in-wsl-figma-desktop-on-windows) |
| `status` says "no Figma file connected…" | Open the file in Figma Desktop, run **Plugins → Development → fig-bridge**, and keep its window open |
| Plugin or follower gets `401` (unauthorized), or `status` says `FIG_BRIDGE_SECRET is not set` | Run the installer again, restart Claude Code, and close and reopen the plugin in Figma |
| A tool says several files are connected | Pass `file` with the file name, or close the plugin in the other files |
| "port … is used by another program" | Free the port, or set `"port"` in `~/.fig-bridge/config.json`, run the installer again and re-import the plugin |
| Plugin does not pick up new code | Close and reopen the plugin; if that fails, re-import the manifest |
| Plugin is not available in a view-only file | Switch to Dev Mode (Dev or Full seat) and run it there |
| Snapshot keeps waiting for the plugin | Open (or reopen) the fig-bridge plugin in the file within `snapshot.pluginWaitSec` seconds (default `120`) |
| `tree.txt` shows `⚠ component set has errors in Figma` | The component set has an error in Figma itself. The screen is still produced, without that instance's props. Fix the component in Figma |
| `rest_*` returns 429 | The REST API rate limit was reached. The error says when to retry; wait until then |
| `status` or tool errors say `leader is v..., this session is v...; close old Claude Code sessions` | An older Claude Code session is still holding the leader port after an upgrade. Close the old Claude Code session(s); newer servers also hand off automatically once idle |

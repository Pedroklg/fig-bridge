---
name: fig-bridge
description: Use for tasks involving Figma designs (implement a screen or component, check fidelity, extract styles, tokens, icons or structure) when the fig-bridge MCP is available.
---

# fig-bridge

Use only on files you have permission to use.

fig-bridge reads the design through the user's own Figma Desktop, using a local plugin built on the official Figma Plugin API. PNGs are rendered by Figma itself, and text, overrides and visibility come resolved. The plugin-based tools do not use the Figma REST API. Outputs go to `figma-exports/` in the folder where Claude Code was opened (change it with `out` in `~/.fig-bridge/config.json`).

## Start

If `.figma/` exists in the repo root, read the local snapshot first (skill `figma-snapshot`) and use these tools only for what is missing or outdated.

1. Run `status`:
   - **No files:** ask the user to run Plugins → Development → fig-bridge in Figma Desktop. In a view-only file, they must use Dev Mode (or on Linux, `open_file` can duplicate to drafts when the file owner allows copying).
   - **More than one file:** pass `file` in every call.
   - **Old leader warning (`leader is v..., this session is v...; close old Claude Code sessions`):** tell the user to close older Claude Code sessions so the current version becomes leader.
   - **Port used by another program:** tell the user to free the port, or set `port` in `~/.fig-bridge/config.json`, run the installer again and re-import the plugin in Figma. A second Claude Code session is not a problem: it becomes a follower automatically.
2. Find the node:
   - Link with `node-id=12-34`: pass `url` directly.
   - "What is selected": `get_selection`.
   - "I'll select it": `wait_for_selection`.
   - Name only: `find_nodes`, or `list_frames` for pages and top-level frames.

## Implement a screen or component

1. `export_png` once to see the target. The preview is downscaled; the saved file is 2x. That PNG is the visual truth.
2. `get_tree` with depth 3. For details, call `get_tree` on the child id instead of deepening the whole screen.
3. `get_css` only on the containers you will implement, depth 1 to 2. Treat it as a spec, not code to paste: Figma CSS fixes sizes that should be fluid.
4. `get_tokens` once per project. Map them to the project's existing tokens before creating loose values.
5. `export_svg` for each icon (it goes to a file). Never redraw an icon: the CSS of a vector only carries its size.
6. Implement in the project's stack and conventions, reusing existing components.
7. Validate by measuring, not by eye:
   ```bash
   # once: save the node JSON with the get_node_json tool ({nodeId})
   node ~/.fig-bridge/tools/measure.mjs --figma figma-exports/<id>-rest.json --page http://localhost:5173/route --root '<component selector>'
   ```
   The output lists only what differs, such as `"Cancel": y +25` or `font 14px (Figma 12px)`. Fix and measure again.
   - Stop when everything is within 2 px. This usually takes 3 to 5 rounds.
   - After 8 rounds without converging, split the component into smaller parts.
   - Side-by-side images are for the final check only. SSIM helps track progress, but a small shift lowers SSIM without being wrong:
     ```bash
     node ~/.fig-bridge/tools/render-html.mjs <page.html|http://localhost:port/route> render.png '<selector>' 2
     node ~/.fig-bridge/tools/compare.mjs figma-exports/<id>@2x.png render.png
     ```
   These tools need the installer's `--with-compare` option.

## Saving tokens

- An identical repeated call with no change in Figma returns one short line. Use `full: true` only if the earlier result left the context.
- Prefer `export_batch` and `get_node_json`, which only write files, over bringing content into the context.
- Do not read saved `.json` files whole. Use `jq` or `grep` for just what you need.
- Take texts from `get_tree`, never from reading the screenshot.
- Hidden layers are excluded by default; use `includeHidden: true` only to investigate states and variants.

## Tools

| Tool | What it does |
| --- | --- |
| `status` | Connected files, server role, output folder |
| `list_frames`, `find_nodes` | Navigate the file |
| `get_selection`, `wait_for_selection` | Work with what the user selects |
| `export_png` | Faithful render: file at the requested scale plus a downscaled preview |
| `export_batch`, `export_svg` | Several PNGs and icons straight to files |
| `get_tree` | Compact structure: type, name, size, id, text, font, layout, colors, component |
| `get_css` | Dev Mode CSS; repeated blocks become references |
| `get_tokens` | Variables by mode and color, text and effect styles |
| `get_node_json` | Full REST-format JSON, file only |
| `snapshot` | Local copy of the file in `.figma/` (see skill `figma-snapshot`) |
| `open_file` | Linux + `figma-linux-next` only: open one Figma link per call and start the plugin (ask the user before passing `restart: true`). Auto-duplicates view-only files to drafts only when permitted (`duplicate`, `freshCopy`); for multiple links, call `open_file` once per link |
| `rest_export_png`, `rest_get_nodes` | Optional; only with `FIGMA_TOKEN`; use the user's token and count against the REST API rate limit |

## REST tools (optional)

If the user's `~/.fig-bridge/.env` has `FIGMA_TOKEN`, `rest_export_png` and `rest_get_nodes` exist. They call the Figma REST API with the user's own token, count against the REST API rate limit, and cache responses for 24 h (`restCacheHours` in `~/.fig-bridge/config.json`). Use them only when Figma Desktop is not available. On a 429, do not retry: tell the user the wait time from the error.

## When the design looks wrong

If the CSS contradicts the PNG (for example, padding larger than a fixed height), follow the PNG and tell the user about the problem in the component.

## Limitations

- Needs Figma Desktop open with the plugin running in the right file. Figma runs one plugin at a time.
- On Linux with `figma-linux-next`, if `status` shows no file connected and the user gave a Figma link, call `open_file` with that link instead of asking them to start the plugin by hand.
- With the plugin open in more than one file, pass `file` in every call.

# Security and Privacy

[Back to README](../README.md)

## Privacy & data

- Everything runs locally. The server binds to loopback only (`127.0.0.1`, `localhost` or `::1`; non-loopback `FIG_BRIDGE_HOST` values fall back to `127.0.0.1` with a warning).
- Local HTTP endpoints (except `/health` and `OPTIONS`) require a per-install shared secret (`FIG_BRIDGE_SECRET`, sent in `X-Fig-Bridge-Secret` and verified in constant time). The installer generates it in `~/.fig-bridge/.env` and embeds it in the built plugin; do not share either file.
- Every request must carry a loopback `Host` header (`127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`) and either no `Origin` header or `Origin: null` (the Figma plugin iframe's origin); any other `Origin` gets 403. Every endpoint except `/health` also requires the secret, so CORS headers alone grant nothing. This blocks cross-origin web pages and DNS rebinding. Request bodies are size-capped (1 MB on `/event` and `/rpc`; 512 MB on `/result`).
- Nothing is sent to third parties. The only outbound calls are the optional REST tools to `api.figma.com` with your token.
- Snapshots and exports stay on your machine.
- The token is optional, local, and used only for the REST tools.
- Do not commit `.figma/` or `figma-exports/`: they may contain confidential designs. The snapshot adds `.figma/` to the project's `.gitignore` automatically when the project is a git repository. Add `figma-exports/` yourself.

## REST API tools (optional)

`rest_export_png` and `rest_get_nodes` are available only when `FIGMA_TOKEN` is set. They are for when Figma Desktop is not open.

- The token is your own personal access token. In Figma: **Settings → Security → Personal access tokens**. Use the scope **File content: Read only** and a short expiry.
- It is stored only in your local `~/.fig-bridge/.env` and used only by these two tools.
- They call `api.figma.com` and respect the REST API rate limits. Responses are cached (`FIG_BRIDGE_REST_CACHE_HOURS`, default `24`). On a 429 the call stops and reports the Retry-After wait. Nothing is retried automatically.

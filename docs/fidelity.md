# Measuring Fidelity

[Back to README](../README.md)

Installed with `--with-compare` / `-WithCompare` (Playwright + Chromium). These tools are optional.

```bash
# 1. Save the node JSON with the get_node_json tool (writes figma-exports/<id>-rest.json)
# 2. Compare text positions, sizes and colors with the rendered page; prints only differences
node ~/.fig-bridge/tools/measure.mjs --figma figma-exports/<id>-rest.json --page http://localhost:5173/route --root '<selector>'

# Optional image check
node ~/.fig-bridge/tools/render-html.mjs <page.html|http://localhost:port/route> render.png '<selector>' 2
node ~/.fig-bridge/tools/compare.mjs figma-exports/<id>@2x.png render.png
```

`measure.mjs` accepts `--threshold <px>` (default `2`), `--viewport <WxH>` (default `1440x900`) and `--json`. `compare.mjs` prints the pixel difference and SSIM, and writes a side-by-side image.

# configui's faceplate host, for `make dev`

`unit-ui.js` and `unit-frame.html` as metalhead-connect's `configui/` has them (where they are
written, since 2026-12-21; before, metalhead-firmware's `host/configui`; copied from firmware
a48e0e0). They run a unit's faceplate in a sandboxed frame, exactly as configui on a device does.
`tools/devserver.mjs` uses a metalhead-connect checkout next to the unit or the SDK when there is
one, else these. Copy them again when configui's change.

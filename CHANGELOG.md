# Changelog

## Unreleased

- **Wake, effect and room-control tools** (15 SDK actions from salt-agent-sdk 0.43.0: `wake_*`, `effect_*`, `room_*`), plus `chat_delegations_list` and `room_set_state_folder` from 0.44.0, each annotated in `src/annotations.mjs`. The dependency range moves to `^0.44.0`; the images (`Dockerfile`, `salt-deploy/docker/mcp.Dockerfile`) strip that dependency and install the sibling SDK repo packed from source, so nothing needs the npm release. `sdk.ref` names the SDK commit. Test helpers remove their `salt-*` temp dirs (`tests/support/cleanup-tmp.mjs`).

## 0.5.0 — 2026-11-18

- **More reach in a person's Firefox:** `salt_browser_locate` (screen point for a real click), `salt_browser_route`, `salt_browser_download` (the file comes back as an MCP resource), `salt_browser_cookies`. `eval` takes `world`, `dialog` takes `mode`. 59 tools.

## 0.4.1 — 2026-11-17

- **`show_screen`** is annotated and listed: "Post a live screen card for the computer you're using into the chat, so the person can watch it and take control." It is an SDK action (`salt-agent-sdk` 0.38.0), exposed like the other SDK actions (not read-only, not destructive, not idempotent, open world). Needs `salt-agent-sdk` >= 0.38.0 installed to appear; the annotation test allows it ahead of the SDK.

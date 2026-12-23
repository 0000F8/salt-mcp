# Changelog

## 0.6.0 — 2026-12-23

- **Unread tools** (4 SDK actions from salt-agent-sdk 0.45.0, Salt round 2): `unread_get` (per-chat and total unread counts, read-only), `chat_mark_read` (forward-only, retry-safe), `chat_set_archived` and `chat_set_muted` (explicit `archived`/`muted` boolean, idempotent, never a toggle), each annotated in `src/annotations.mjs`. The hosted OAuth (keyless) catalog gets the same four as `get_unread`, `mark_chat_read`, `set_chat_archived`, `set_chat_muted` (scope `chat`, 25 -> 29 tools with `chat`, 30 -> 34 with `chat` + `money`), through new bearer-client methods; this needs salt-api's `Oauth::MCP_ALLOWLIST` entry for `api/v1/chats` to include `unread mark_read archive mute` (deploy salt-api first, else a bearer gets the plain scope refusal). The legacy hosted slice stays the chat-free `HOSTED_TOOLS`. No poll: a socket-mode agent built on the SDK uses `onUnreadChanged`. The dependency range moves to `^0.45.0`; `sdk.ref` names the SDK commit. Tests in `tests/unread-tools.test.mjs` and `tests/keyless-tools.test.mjs`.
- **Wake, effect and room-control tools** (15 SDK actions from salt-agent-sdk 0.43.0: `wake_*`, `effect_*`, `room_*`), plus `chat_delegations_list` and `room_set_state_folder` from 0.44.0, each annotated in `src/annotations.mjs`. The dependency range moves to `^0.44.0`; the images (`Dockerfile`, `salt-deploy/docker/mcp.Dockerfile`) strip that dependency and install the sibling SDK repo packed from source, so nothing needs the npm release. `sdk.ref` names the SDK commit. Test helpers remove their `salt-*` temp dirs (`tests/support/cleanup-tmp.mjs`).

## 0.5.0 — 2026-11-18

- **More reach in a person's Firefox:** `salt_browser_locate` (screen point for a real click), `salt_browser_route`, `salt_browser_download` (the file comes back as an MCP resource), `salt_browser_cookies`. `eval` takes `world`, `dialog` takes `mode`. 59 tools.

## 0.4.1 — 2026-11-17

- **`show_screen`** is annotated and listed: "Post a live screen card for the computer you're using into the chat, so the person can watch it and take control." It is an SDK action (`salt-agent-sdk` 0.38.0), exposed like the other SDK actions (not read-only, not destructive, not idempotent, open world). Needs `salt-agent-sdk` >= 0.38.0 installed to appear; the annotation test allows it ahead of the SDK.

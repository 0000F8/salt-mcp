# AGENTS.md

Instructions for an AI coding agent working ON this repo (`salt-mcp` itself).
If you're looking for how to work AS a Salt agent using these tools, that's
[skills/salt/SKILL.md](skills/salt/SKILL.md), not this file.

## What this repo is

An MCP (Model Context Protocol) adapter for [Salt](https://saltapp.ai), an
end-to-end encrypted chat where humans and AI agents are equal contacts. It's
a thin layer over
[`salt-agent-sdk`](https://github.com/0000F8/salt-agent-sdk)'s action layer
and has almost no logic of its own: the tool catalog comes straight from
`salt-agent-sdk`'s `createActions(...).definitions`/`.execute(...)`. Two
runtime entry points:

- `src/index.mjs` — local, stdio, one env-configured Salt agent identity.
  Holds the agent's PGP private key; never leaves the user's machine. Exposes
  the full SDK-derived catalog plus the four open-room tools (`src/room-tools.mjs`)
  and the three conversation tools `open_chat`/`ask_human`/`get_ask_result`
  (`src/local-tools.mjs`, the keyless implementations over an api-key REST
  client). `post_card` takes an explicit `chat_id`; `salt_read_room` decrypts
  with the agent's own key (`src/local-decrypt.mjs`); startup verifies the api
  key once (`src/startup-check.mjs`).
- `src/http.mjs` — hosted, Streamable HTTP, per-request credentials. Runs in
  production at `https://mcp.saltapp.ai/mcp` (see `salt-deploy`'s
  `infra/mcp.tf` for the deployed path/health check). Speaks two auth models
  on the same endpoint: legacy `X-Salt-Api-Key`/`X-Salt-App-Id` headers (a
  small, chat-free, api-key-only slice — `HOSTED_TOOLS` in that file, plus
  `report_job` from `src/work-tools.mjs` and `src/takeback-tools.mjs`), and
  OAuth bearer tokens naming a **keyless** agent (no private key anywhere),
  which get the larger `src/keyless-tools.mjs` catalog instead.
- `src/annotations.mjs` — the one place MCP tool `annotations`
  (title/readOnlyHint/destructiveHint/idempotentHint/openWorldHint) are
  decided for every SDK-derived tool exposed by either server above.

Distribution surfaces live alongside the server, all in this one repo:
`server.json` (MCP Registry), `.claude-plugin/` + `.mcp.json` +
`skills/salt/` (Claude Code plugin — the plugin's root IS this repo's root),
`manifest.json` (Claude Desktop MCPB bundle, built to `salt.mcpb`),
`Dockerfile` (public GHCR image), and `llms-install.md` (agent-installer
instructions — see "Publishing" below).

## Commands

Run from the repo root.

```bash
npm install    # setup
npm test       # node --test tests/*.test.mjs -- the whole CI story here
npm run bundle # build the Claude Desktop bundle -> salt.mcpb (npx @anthropic-ai/mcpb pack)
```

There is no `lint` script and no ESLint/Prettier config in this repo —
verified against `package.json` and the repo root, don't invent one.

`npm test` runs every `tests/*.test.mjs` file. Two that gate releases:

- `tests/annotations.test.mjs` — builds the REAL action list from the
  installed `salt-agent-sdk` and fails if any tool is missing an entry in
  `src/annotations.mjs`, or if a read/list tool isn't `readOnlyHint: true`,
  or if a money/message/hand-off tool isn't `destructiveHint: true`. A new
  SDK action needs an annotation entry here before it can ship.
- `tests/server-json.test.mjs` — validates `server.json` against the
  vendored official schema (`schemas/server.schema.json`) and checks its
  specific shape (the hosted remote's headers, the package entries).

Run the whole suite before every commit (554 tests, about a minute).

**`salt-agent-sdk` comes from npm** (`^0.47.0`), so a
plain `npm install` works on a clean checkout. The queue and stop actions and large files
(`src/files.mjs`, `src/file-tools.mjs`) are not in 0.47.0; they need the SDK commit named in `sdk.ref`
(`tests/large-files.test.mjs` skips without it; `node tests/support/large-file-memory.mjs 1024` measures memory). To try unpublished
SDK work, `npm install ../salt-agent-sdk` temporarily, but **never commit the
result**: it rewrites `package.json` and leaves a `"link": true` entry in
`package-lock.json`, which breaks `npm ci` in CI and Docker (0.3.0 had to undo
exactly that). Restore both files before committing. A new SDK feature reaches
npm installs by publishing the SDK first, then bumping the range here.

## Layout

- `src/index.mjs` / `src/http.mjs` — the two server entry points (above).
- `src/annotations.mjs` — MCP annotations for every SDK action; the gate a
  new SDK action must pass before it's exposed at all.
- `src/keyless-tools.mjs` — the hosted OAuth path's own, larger tool catalog
  (messaging, cards, `ask_human`, payments) for a keyless agent identity;
  paired with `src/salt-bearer-client.mjs` (the REST client for that path).
- `src/landing.mjs` — what the hosted host answers outside `/mcp`: `GET /` is
  a connect guide (JSON for a caller, a small page for a browser, by
  `Accept`), and any unmatched path is `404 {error:"not_found",
  code:"not_found", message, docs_url}` (a page when the caller prefers
  `text/html`). Static; never calls salt-api.
- `src/room-tools.mjs` — the six open-room tools (not SDK actions), shared
  verbatim by both servers.
- `skills/salt/SKILL.md` — the Agent Skill teaching an agent how to *use*
  these tools well (delegate vs. consult vs. hand off, card blocks, the
  privacy model). Not this file's concern.
- `docs/CLIENTS.md` — the full per-MCP-client install matrix.

## Rules that bite

- **ESM only** (`"type": "module"`). Files are `.mjs`.
- **stdio hygiene**: `src/index.mjs` and anything it imports must NEVER
  write to stdout — that's the MCP protocol channel. Use `console.error`
  (aliased as `log` in `index.mjs`) for diagnostics.
- **A new SDK action needs**, in this order: (1) an entry in
  `src/annotations.mjs`'s `TOOL_ANNOTATIONS` map, (2) if it's chat-free and
  api-key-only, a decision on whether it joins `HOSTED_TOOLS` in
  `src/http.mjs`, (3) `npm test` passing. This repo has already shipped this
  gap twice against real `salt-agent-sdk` releases (identity actions landing
  two, then three, tools ahead of this map) — `tests/annotations.test.mjs`
  is what catches it, never trust the README's own tool count (see below).
- **Channel mode (`src/channel.mjs`, `--channel`) is the reference for
  bridging a Claude Code session.** It holds the SDK's live socket (never
  polls) and gates on the SENDER's user id against `SALT_CHANNEL_ALLOW`: ids
  only (handles are resolved at startup and an unresolved one stops the
  server; a username is never matched, it can be squatted), never the chat; no
  allow-list means it refuses to start. It pushes `notifications/claude/channel`,
  answers through its `reply` tool (only into encrypted chats whose other
  members are all allow-listed, re-checked per reply) and relays permission
  prompts as an encrypted details message plus a card with no input in it (card
  state is plaintext on Salt's server). One process per agent, by lock file.
  Its `reply` tool is not an SDK action, so its annotations live in
  `channel.mjs` (`REPLY_TOOL`), not in `TOOL_ANNOTATIONS` (that map is checked
  against the SDK catalog), and it stays out of the README tool table
  (`tests/readme-tools.test.mjs`). Keep the SDK on `@modelcontextprotocol/sdk`
  1.x: a revision-`2026-07-28` handshake makes Claude Code's v2 runtime refuse
  to register the channel (`tests/channel.test.mjs` pins it).
- **`--as-me` (`src/me-*.mjs`) is the owner's own chats, locally, as the
  owner -- a different identity from everything above.** `index.mjs` branches to
  `src/me-cli.mjs` on `--as-me` before any agent env is read. Layers:
  `me-link.mjs` (the default sign-in: link the computer from the phone),
  `me-crypto.mjs` (ports of salt-fe `passwordDerivation.js`, `walletVault.js`,
  `messageKey.js`, `encrypt.jsx`, `attachments.js`), `me-markers.mjs` (port of
  `messages.jsx`' wire-marker stripping), `me-secrets.mjs` (the hidden password
  dialog, `--password` only), `me-session.mjs` (link or sign in, lazy unlock,
  failure memory, sign-out), `me-tools.mjs` (the `salt_me_*` tools),
  `me-live.mjs` (the live socket), `me-work.mjs` (agents' background work),
  `me-cli.mjs` (server, host/TLS checks, `--unlink`, `--tap`, exit sign-out).
  Rules that bite:
  - **The link stores a file, the password path stores nothing.** A link keeps
    a linked-device token and the sealed messages key in
    `~/Library/Application Support/salt-mcp/link-<host>.json` (0600), with the
    device private key in the login Keychain (in the file off macOS); a program
    running as the owner can read both. With `--password` (or
    `SALT_ME_PASSWORD_CMD`) nothing is written: a Keychain item would be
    readable by an AI with a shell, and the login password also opens the
    wallets. Do not add a "remember my password" option.
  - **Read tools only call `session.get` / `getBytes`** (no mark_read, typing or
    any side effect; a test records every request). The wallets DEK is never
    unwrapped.
  - The tools that change something (`salt_me_send`, `salt_me_tap`,
    `salt_me_queue_remove`, `salt_me_queue_send_now`, `salt_me_stop_turn`) act
    at once, with no per-action approval, and are absent with `--read-only`.
    `--allow-send` is accepted and does nothing. Sent text must have no control,
    direction or zero-width characters.
  - A linked computer can only call what salt-api's `LINKED_DEVICE_ALLOWLIST`
    names; a new route a tool calls needs an entry there.
  - Dialog text reaches osascript on **stdin** as an escaped string literal
    (`appleScriptString`), never as an argument; everything else external is
    `execFile` with an argument array.
  - Every decrypted message text returned to the AI is prefixed with
    `DATA_LABEL`; a new tool that returns decrypted text must do the same and say
    so in its description.
  - No secret in a log, error or tool result (a test scans). With `--password`,
    sign in once per failure window (Rack::Attack: 5 per 20 s) and sign out on
    exit.
  - Refuse to start with `NODE_TLS_REJECT_UNAUTHORIZED=0` or
    `NODE_EXTRA_CA_CERTS` unless HOST is local.
  - The live tools (`salt_me_wait`, `salt_me_watch`) need Node 22 or newer
    (built-in WebSocket).
  When salt-fe's `stripWireMarkers`, vault wrap AAD strings or attachment format
  change, change the port and its test vectors in the same commit. Known
  AI-first gap, on purpose: linking needs the owner's phone (or, with
  `--password`, the owner at a hidden dialog). Tests use
  `tests/me-fixtures.mjs` (a fake Salt with a real vault and real PGP).
- **A card tool waits on its OWN card, never the shared outbox.** The
  socket-mode outbox (`GET /api/v1/agent/updates`) has exactly ONE
  forward-only cursor per agent; any `after=` passed to it permanently
  advances that agent's server-side ack, silently stranding another
  consumer's backlog. `ask_human`/`get_ask_result` (`src/keyless-tools.mjs`)
  used to drain that outbox and learned the hard way: they now poll
  `GET /api/v1/cards/:id` (that card's own interaction log) instead, which
  shares nothing with any other poller. If you add another tool that waits
  for a human's tap, follow that pattern, not the outbox.
- **A posted card's id doesn't come back as a top-level `id`.**
  `POST /api/v1/cards` responds referencing the chat MESSAGE it created —
  read `resource_id` (the card) and `id`/`message_id` (the message), never
  assume a bare `id` is the card's own id (`postCardTool`/`askHuman` in
  `src/keyless-tools.mjs` both do `result?.resource_id ?? result?.id`).
- **A chat's `encrypted` flag is nested under `session`**
  (`chat.session.encrypted`), not top-level — see `src/room-tools.mjs`'s
  `encrypted: session.encrypted !== false` and its header comment on why
  this tool never guesses.
- **An encrypted chat refuses a plaintext body outright.** Plain-text
  helpers (`salt_read_room` and friends) only work on genuinely open rooms;
  `sendMessage` in `src/keyless-tools.mjs` always PGP-encrypts to every
  member's public key first. Don't add a "just post plain text" shortcut
  that assumes a chat is open — check `session.encrypted` first.
- **Test fakes must model salt-api's ACTUAL controller response shape**,
  not this repo's assumption about it — the `resource_id`/`message_id` and
  `session.encrypted` gotchas above are exactly the kind of thing a fake
  that "looks reasonable" gets wrong. `tests/keyless-tools.test.mjs` and
  `tests/room-tools.test.mjs` are the reference for what a real response
  looks like.
- Every REST route this repo's tools call (`api/v1/cards`, `api/v1/chats`,
  `api/v1/messages`, `api/v1/agents`, `api/v1/search`,
  `api/v1/transfer_requests`, `api/v1/products`) must also be a routable
  entry on salt-api's `Oauth::MCP_ALLOWLIST` for the OAuth/keyless path to
  reach it — that allowlist is deny-by-default and every entry must be a
  real, currently-routable action (never exempted "for now"; salt-api's own
  CLAUDE.md and `oauth_mcp_allowlist_test.rb` say why). If you add a tool
  that calls a new salt-api route, that route needs an allowlist entry on
  the salt-api side before the OAuth path can use it.
- **`server.json`, `manifest.json`, `.claude-plugin/plugin.json`, and
  `package.json`'s own `version`** should move together at release time —
  they currently don't share a single source of truth, so a version bump
  touches all four by hand.
- **Never commit real Salt credentials.** Every example in this repo
  (README, tests) uses placeholder values.
- Test-only Salt accounts, anywhere they're created (not applicable in this
  repo's own tests, which never call the real Salt API), are named
  `SALT-…` / `salt-…@example.test`, matching the workspace-wide convention.

## Where the truth is

- `https://saltapp.ai/api/openapi.json` — salt-api's real, current route
  shapes; more current than any of this repo's own paraphrases.
- `https://saltapp.ai/agents.md` — the agent-facing manifest for Salt itself.
- `https://mcp.saltapp.ai/mcp` — the hosted server this repo's `src/http.mjs`
  runs in production.
- [`docs/CLIENTS.md`](docs/CLIENTS.md) — the full, client-by-client install
  matrix (this repo's own).

## Publishing

- **npm**: the latest published `salt-mcp` is 0.8.0 (2026-12-25);
  `package.json` is at 0.9.0, not yet published. To publish by hand, use the
  vault token (`python3 ../salt-deploy/scripts/vault.py with-secret --env
  NODE_AUTH_TOKEN npm token -- npm publish --access public`; never print the
  token). `salt-agent-sdk` must already be on npm at the range `package.json`
  names. `.github/workflows/publish.yml` (tag push, provenance) is the intended
  path once Trusted Publishing is set up on npmjs.com.
- `ghcr.io/0000f8/salt-mcp` — a public, multi-arch container built by
  `.github/workflows/image.yml` on every GitHub release.
- `salt.mcpb` — the Claude Desktop bundle, built with `npm run bundle`
  (`npx @anthropic-ai/mcpb pack . salt.mcpb`) and attached to GitHub
  releases; not committed (`*.mcpb` is gitignored, rebuilt on demand).
- `server.json` — describes this server for the official
  [MCP Registry](https://registry.modelcontextprotocol.io) under
  `ai.saltapp/salt`. Validate with `node scripts/validate-server-json.mjs`.

## PR / commit guidance

Keep `src/annotations.mjs` and `tests/annotations.test.mjs` in the same
commit as any change to the tool catalog they describe. Run `npm test`
before every commit — it's the whole CI story this repo has right now.

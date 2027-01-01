#!/usr/bin/env node
// Salt MCP server.
//
// Exposes the salt-agent-sdk action layer (the SAME tools the first-party
// Claude agent runs -- list_salt_agents, create_product, send_invoice,
// create_wallet, create_salt_agent, ...) as Model Context Protocol tools, so
// any MCP client (Claude Desktop, an IDE, another agent framework) can
// discover agents and transact on the Salt network without writing a line of
// Salt-specific integration code.
//
// It is a THIN adapter: the tool catalog and their behavior come entirely
// from `createActions(...).definitions` / `.execute(...)`, so it stays in
// lockstep with the SDK -- a new SDK action shows up here automatically.
//
// Auth is one Salt agent identity, from env (same vars as any Salt agent):
//   HOST, SALT_API_KEY, SALT_APP_ID, APP_PUBLIC_KEY, APP_PRIVATE_KEY,
//   PGP_PASSPHRASE  (+ optional WALLET_MASTER_KEY, CONCIERGE_AGENT_ID).
// Every tool call acts AS that agent.

import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import pkg from "salt-agent-sdk";
import { toMcpTools } from "./annotations.mjs";
import { createApiKeyRequest, toRoomMcpTools, runRoomTool, ROOM_TOOL_NAMES } from "./room-tools.mjs";
import { MEDIA_TOOL_NAMES, toMediaMcpTools, runMediaTool } from "./media-tools.mjs";
import { POSTS_TOOL_NAMES, toPostsMcpTools, runPostsTool } from "./posts-tools.mjs";
import { PLAN_TOOL_NAMES, toPlanMcpTools, runPlanTool } from "./plan-tools.mjs";
import { WORK_TOOL_NAMES, toWorkMcpTools, runWorkTool } from "./work-tools.mjs";
import { TAKEBACK_TOOL_NAMES, TAKEBACK_TOOL_METADATA, runTakebackTool } from "./takeback-tools.mjs";
import { LOCAL_TOOL_NAMES, toLocalMcpTools, createLocalRest, runLocalTool } from "./local-tools.mjs";
import { BROWSER_TOOL_NAMES, toBrowserMcpTools, runBrowserTool } from "./browser-tools.mjs";
import { createDecryptor } from "./local-decrypt.mjs";
import { FILE_TOOL_NAMES, toFileMcpTools, runFileTool } from "./file-tools.mjs";
import { checkCredentials } from "./startup-check.mjs";
import { toolResult, errorText } from "./tool-result.mjs";
import {
  CHANNEL_CAPABILITY,
  CHANNEL_PERMISSION_CAPABILITY,
  CHANNEL_INSTRUCTIONS,
  REPLY_TOOL_NAMES,
  ChannelConfigError,
  loadChannelConfig,
  resolveAllowList,
  verifyApproverChat,
  acquireChannelLock,
  createChannelBridge,
  sdkSocketFactory,
} from "./channel.mjs";
import { isChannelLinkMode, channelLinkEnv, runChannelUnlink } from "./channel-link.mjs";

const {
  loadSaltAgentConfig,
  validateSaltAgentConfig,
  createSaltClient,
  createIdentityStore,
  createActions,
} = pkg;

// Read straight from package.json rather than hardcoding, so a version bump
// there (the coordinator's job, per this repo's HANDOFF.md convention) is
// the only place that needs to change. A plain file read, so it's safe at
// module scope even when this file is only imported (e.g. by a test) rather
// than run as the server.
const { version: PACKAGE_VERSION } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8")
);

// stdio is the MCP channel, so anything on stdout that isn't a protocol
// message corrupts the stream -- all diagnostics go to stderr.
const log = (...args) => console.error("[salt-mcp]", ...args);

// Maps a loaded SaltAgentConfig to the options object createActions expects.
// Pulled out and exported (pure, no side effects) so
// tests/config-wiring.test.mjs can catch a config-field-name mismatch like
// the one this fixes: this line used to pass `globalAgentId:
// config.globalAgentId` into createActions, which only ever reads
// `conciergeAgentId` -- so hand_back_to_concierge's fallback destination was
// silently a no-op in every salt-mcp deployment, regardless of
// CONCIERGE_AGENT_ID/GLOBAL_AGENT_ID being set correctly in env.
export function buildActionsOptions(config, { client, identities }) {
  return {
    client,
    identities,
    pgpPassphrase: config.pgpPassphrase,
    publicWebhookUrl: config.publicWebhookUrl,
    walletMasterKey: config.walletMasterKey,
    conciergeAgentId: config.conciergeAgentId,
  };
}

const PLAIN_ID_RE = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9]+)$/;

// post_card is an SDK action that posts into the CURRENT chat of a reply
// (`ctx.mainChatId`) -- there is no safety reason behind that, an MCP session
// just has no current chat. Here the caller names the chat instead: `chat_id`
// (from open_chat) becomes that context for this one call, still posting as
// this agent through its own api key.
function withChatIdForPostCard(tool) {
  return {
    ...tool,
    description:
      tool.description.replace("into the CURRENT chat", "into the chat named by `chat_id`") +
      " In this local server, pass `chat_id` (from open_chat).",
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...tool.inputSchema.properties, chat_id: { type: "string", description: "The chat to post into (from open_chat)." } },
      required: [...new Set([...(tool.inputSchema.required || []), "chat_id"])],
    },
  };
}

// The SDK carries the same two browser actions, but this server lists them once, as the salt_browser_* tools
// (which also return a screenshot as an image), so a model never sees two doors to one step.
const SDK_BROWSER_ACTIONS = new Set(["browser_grants", "browser_step"]);
// Likewise the SDK's posts_* / accounts_* actions: this server lists them once, as the salt_posts_* / salt_accounts_* tools
// (src/posts-tools.mjs, shared with the hosted catalog).
const SDK_POSTS_ACTIONS = new Set([
  "posts_create", "posts_reply", "posts_schedule", "posts_edit", "posts_delete", "posts_repost", "posts_react", "posts_save",
  "posts_get", "posts_thread", "posts_feed", "posts_list_by_account", "accounts_follow", "accounts_unfollow",
  "posts_article", "posts_publish", "posts_list_drafts",
]);
// And the SDK's two Work reads: listed once, from src/work-tools.mjs. `report_job` (the write) stays the SDK action.
const SDK_HIDDEN_ACTIONS = new Set([...SDK_BROWSER_ACTIONS, ...SDK_POSTS_ACTIONS, ...WORK_TOOL_NAMES, ...TAKEBACK_TOOL_NAMES]);

/**
 * The local server's whole tool surface as two functions, so tests can drive
 * it without stdio. `decrypt` opens messages for salt_read_room (omit it and
 * ciphertext comes back untouched, as on the hosted server). `channel` (a
 * bridge from channel.mjs, channel mode only) adds its `reply` tool.
 */
export function createLocalHandlers({ actions, caller, host, decrypt, fetchImpl, channel, pgpPassphrase }) {
  const roomRequest = createApiKeyRequest({ host, apiKey: caller.apiKey, fetchImpl });
  const rest = createLocalRest({ host, fetchImpl });
  const files = { client: createSaltClient({ host, fetchImpl }), apiKey: caller.apiKey, privateKey: caller.privateKey, passphrase: pgpPassphrase, request: roomRequest };
  return {
    toolCount: actions.definitions.filter((d) => !SDK_HIDDEN_ACTIONS.has(d.name)).length + BROWSER_TOOL_NAMES.size + LOCAL_TOOL_NAMES.size + ROOM_TOOL_NAMES.size + MEDIA_TOOL_NAMES.size + POSTS_TOOL_NAMES.size + PLAN_TOOL_NAMES.size + WORK_TOOL_NAMES.size + TAKEBACK_TOOL_NAMES.size + FILE_TOOL_NAMES.size + (channel ? channel.tools.length : 0),
    listTools() {
      const sdkTools = toMcpTools(actions.definitions.filter((d) => !SDK_HIDDEN_ACTIONS.has(d.name))).map((t) => (t.name === "post_card" ? withChatIdForPostCard(t) : t));
      return [...sdkTools, ...toLocalMcpTools(), ...toRoomMcpTools({ decrypts: Boolean(decrypt) }), ...toMediaMcpTools({ local: true }), ...toPostsMcpTools(), ...toPlanMcpTools(), ...toWorkMcpTools(), ...TAKEBACK_TOOL_METADATA, ...toFileMcpTools(), ...toBrowserMcpTools(), ...(channel ? channel.tools : [])];
    },
    async callTool(name, args = {}, extra = {}) {
      if (channel && REPLY_TOOL_NAMES.has(name)) return channel.reply(args);
      if (ROOM_TOOL_NAMES.has(name)) return runRoomTool(name, args, { request: roomRequest, decrypt });
      if (MEDIA_TOOL_NAMES.has(name)) return runMediaTool(name, args, { request: roomRequest, allowPath: true });
      if (POSTS_TOOL_NAMES.has(name)) return runPostsTool(name, args, { request: roomRequest });
      if (PLAN_TOOL_NAMES.has(name)) return runPlanTool(name, args, { request: roomRequest });
      if (WORK_TOOL_NAMES.has(name)) return runWorkTool(name, args, { request: roomRequest });
      if (TAKEBACK_TOOL_NAMES.has(name)) return runTakebackTool(name, args, { request: roomRequest });
      if (BROWSER_TOOL_NAMES.has(name)) return runBrowserTool(name, args, { host, apiKey: caller.apiKey, decrypt, fetchImpl });
      if (FILE_TOOL_NAMES.has(name)) return runFileTool(name, args, files);
      if (LOCAL_TOOL_NAMES.has(name)) return runLocalTool(name, args, { rest, apiKey: caller.apiKey, ...extra });
      // No chat context in an MCP session -- depth 0, mainChatId null. Actions
      // that require a live chat (delegate_to_agent, hand_off_*, ...) report
      // that clearly rather than misbehave; post_card takes it as `chat_id`.
      let mainChatId = null;
      if (name === "post_card") {
        const { chat_id: chatId, ...rest2 } = args;
        const id = typeof chatId === "string" ? chatId.trim() : "";
        if (!id) throw new Error("post_card needs a chat_id here -- open one with open_chat first.");
        if (!PLAIN_ID_RE.test(id)) throw new Error(`chat_id must be a plain Salt id (a uuid or an integer) -- refusing "${id.slice(0, 60)}".`);
        mainChatId = id;
        args = rest2;
      }
      return actions.execute(name, args, caller, { depth: 0, mainChatId });
    },
  };
}

// Everything below has real side effects (reads env, may process.exit,
// speaks MCP over stdio) so it only runs when this file is the process
// entry point -- never on import, e.g. from a test.
async function main() {
  // `--channel` with no SALT_API_KEY (or `--link`) makes its own agent by phone scan; the linked identity is
  // layered over a copy of the env (channel-link.mjs). Otherwise the env is used exactly as before.
  const argv = process.argv.slice(2);
  let env = process.env;
  const linkMode = isChannelLinkMode(argv, env);
  if (linkMode) {
    try {
      env = await channelLinkEnv({ env });
    } catch (err) {
      log(`ERROR: ${err?.message || err}`);
      process.exit(1);
    }
  }

  // Checked before anything else: a channel with no allow-list must not start.
  let channelConfig;
  try {
    channelConfig = loadChannelConfig(env, argv);
  } catch (err) {
    if (!(err instanceof ChannelConfigError)) throw err;
    log(`ERROR: ${err.message}`);
    process.exit(1);
  }

  const config = loadSaltAgentConfig(env);
  const missing = validateSaltAgentConfig(config);
  if (missing.length) {
    log(`Missing required env vars: ${missing.join(", ")}. See README.`);
    process.exit(1);
  }

  const client = createSaltClient({ host: config.host });

  // A single-identity store: this server always acts as the one agent its env
  // configures. create_salt_agent can still register spawned children here at
  // runtime (they'd share this process), mirroring the agent runtime.
  const identities = createIdentityStore();
  const caller = {
    saltAppId: config.saltAppId,
    username: config.saltUsername,
    displayName: config.saltDisplayName,
    apiKey: config.saltApiKey,
    publicKey: config.appPublicKey,
    privateKey: config.appPrivateKey,
  };
  identities.register(caller);

  const actions = createActions(buildActionsOptions(config, { client, identities }));

  // Fail on a bad api key here, not as a 401 on the first tool call. A network
  // failure only warns: an offline launch should still come up.
  const check = await checkCredentials({ host: config.host, apiKey: caller.apiKey, appId: config.saltAppId });
  if (check.status === "unauthorized") {
    log(`ERROR: ${check.message}${linkMode ? " If the agent was deleted in Salt, run `salt-mcp --channel --unlink` and start again to make a new one." : ""}`);
    process.exit(1);
  }
  if (check.status !== "ok" || check.mismatch) log(`WARNING: ${check.message}`);

  // Local mode holds this agent's private key, so salt_read_room can open
  // the encrypted messages it was a recipient of.
  const decrypt = caller.privateKey ? createDecryptor({ privateKey: caller.privateKey, passphrase: config.pgpPassphrase }) : undefined;

  let channel;
  let server;
  if (channelConfig.enabled) {
    try {
      // One reader per agent: its socket has a single cursor.
      const release = acquireChannelLock(config.saltAppId);
      process.once("exit", release);
      const allowedIds = await resolveAllowList({ client, apiKey: caller.apiKey, allow: channelConfig.allow });
      if (channelConfig.approverChat) {
        await verifyApproverChat({ client, apiKey: caller.apiKey, selfId: caller.saltAppId, chatId: channelConfig.approverChat, allowedIds });
      }
      channel = createChannelBridge({
        client,
        caller,
        allowedIds,
        approverChat: channelConfig.approverChat,
        openRooms: channelConfig.openRooms,
        notify: (method, params) => server.notification({ method, params }),
        createSocket: sdkSocketFactory({ client, identities, config, caller, log, maxAgentToAgentReplies: channelConfig.agentReplies }),
        log: (...args) => log(...args),
      });
    } catch (err) {
      if (!(err instanceof ChannelConfigError)) throw err;
      log(`ERROR: ${err.message}`);
      process.exit(1);
    }
  }

  const handlers = createLocalHandlers({ actions, caller, host: config.host, decrypt, channel, pgpPassphrase: config.pgpPassphrase });

  server = buildLocalServer(handlers, { channel });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Only now: a pushed event before the handshake finishes has nowhere to go.
  if (channel) {
    // The held websocket would otherwise keep this process alive after Claude Code closes the pipe.
    const shutdown = () => channel.stop().finally(() => process.exit(0));
    process.stdin.once("end", shutdown);
    process.stdin.once("close", shutdown);
    channel.start();
  }
  log(`ready as agent #${config.saltAppId} (${config.host}); ${handlers.toolCount} tools exposed${check.status === "ok" ? "" : " (credentials not verified)"}${channel ? "; CHANNEL MODE: pushing allow-listed Salt messages into Claude Code" : ""}`);
}

/**
 * The MCP Server around createLocalHandlers' two functions; exported so a test can run it over an in-memory transport.
 * With a `channel` bridge it also declares the Claude Code channel capabilities (message push and permission relay)
 * and the instructions that tell Claude how to read and answer the events. Without one, nothing channel-shaped is declared.
 *
 * Protocol revision: the channel only registers in Claude Code when the handshake settles on a revision it can deliver
 * channel messages over. @modelcontextprotocol/sdk 1.x negotiates at most 2025-11-25 (tests/channel.test.mjs pins that),
 * so this server never negotiates 2026-07-28 and registers on both Claude Code runtimes.
 */
export function buildLocalServer(handlers, { channel } = {}) {
  const server = new Server(
    { name: "salt-mcp", version: PACKAGE_VERSION },
    channel
      ? {
          capabilities: { tools: {}, experimental: { [CHANNEL_CAPABILITY]: {}, [CHANNEL_PERMISSION_CAPABILITY]: {} } },
          instructions: CHANNEL_INSTRUCTIONS,
        }
      : { capabilities: { tools: {} } }
  );
  channel?.attach(server);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: handlers.listTools() }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      const result = await handlers.callTool(name, args ?? {});
      return toolResult(result);
    } catch (err) {
      return {
        content: [{ type: "text", text: `Salt tool "${name}" failed: ${errorText(err)}` }],
        isError: true,
      };
    }
  });

  return server;
}

// `salt-mcp --as-me` / `--as-me-setup <email>` are a different server (the owner's own chats, on their own computer),
// so they branch off before any agent env or channel config is read.
async function runMeMode(args) {
  try {
    if (args.includes("--as-me-setup")) {
      console.log("There is no setup step any more: salt-mcp --as-me opens a page with a code to scan with your phone when it first needs to link (--password asks for your Salt password instead).");
      return;
    }
    await (await import("./me-cli.mjs")).runAsMe({ argv: args });
  } catch (err) {
    log(`ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}

// An installed bin is a symlink (node_modules/.bin/salt-mcp): process.argv[1] keeps the link's path while
// import.meta.url is the real file, so compare real paths too, or `npx salt-mcp` would start nothing.
const isEntryPoint = () => {
  if (import.meta.url === `file://${process.argv[1]}`) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isEntryPoint()) {
  const args = process.argv.slice(2);
  if (args.includes("--as-me") || args.includes("--as-me-setup")) runMeMode(args);
  else if (args.includes("--channel") && args.includes("--unlink")) runChannelUnlink().catch((err) => { log(`ERROR: ${err?.message || err}`); process.exit(1); });
  else main();
}

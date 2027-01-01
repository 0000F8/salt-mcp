// list_work and get_work_item (src/work-tools.mjs): paths as salt-api's WorkController routes them, on the local and hosted servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "salt-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/http.mjs";
import { createSaltBearerClient } from "../src/salt-bearer-client.mjs";
import { WORK_TOOL_NAMES, runWorkTool } from "../src/work-tools.mjs";
import { TOOL_ANNOTATIONS } from "../src/annotations.mjs";
import { KEYLESS_TOOLS, runKeylessTool } from "../src/keyless-tools.mjs";
import { createLocalHandlers } from "../src/index.mjs";
import { createMeHandlers, DATA_LABEL } from "../src/me-tools.mjs";

const recorder = () => {
  const calls = [];
  return { calls, request: async (method, path, body) => (calls.push({ method, path, body }), {}) };
};

test("list_work and get_work_item read the routes with the filters given", async () => {
  const { calls, request } = recorder();
  await runWorkTool("list_work", {}, { request });
  await runWorkTool("list_work", { state: "all", chat_id: "c-1", agent_id: "a-1", cursor: "x=" }, { request });
  await runWorkTool("get_work_item", { kind: "job", ref: "job:1.b" }, { request });
  await runWorkTool("get_work_item", { kind: "job", ref: "j1", agent_id: "a-1" }, { request });
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [
    ["GET", "/api/v1/work"],
    ["GET", "/api/v1/work?state=all&chat_id=c-1&agent_id=a-1&cursor=x%3D"],
    ["GET", "/api/v1/work/job/job%3A1.b"],
    ["GET", "/api/v1/work/job/j1?agent_id=a-1"],
  ]);
});

test("a bad kind, ref, state or id never reaches Salt", async () => {
  const { calls, request } = recorder();
  for (const [name, input] of [["list_work", { state: "live" }], ["list_work", { chat_id: "../x" }], ["get_work_item", { kind: "mandate", ref: "a" }], ["get_work_item", { kind: "job", ref: "../a" }], ["get_work_item", { kind: "job" }]]) {
    await assert.rejects(runWorkTool(name, input, { request }));
  }
  assert.equal(calls.length, 0);
});

test("stop_work_item posts the stop and is a write", async () => {
  const { calls, request } = recorder();
  await runWorkTool("stop_work_item", { ref: "job:1", agent_id: "a-1" }, { request });
  await assert.rejects(runWorkTool("stop_work_item", { ref: "../a" }, { request }));
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [["POST", "/api/v1/work/job/job%3A1/stop?agent_id=a-1"]]);
  assert.equal(KEYLESS_TOOLS.find((t) => t.name === "stop_work_item").annotations.readOnlyHint, false);
});

test("the reads are read-only; all are on the hosted catalog with chat scope, and listed once locally", () => {
  for (const name of WORK_TOOL_NAMES) {
    const tool = KEYLESS_TOOLS.find((t) => t.name === name);
    assert.ok(tool, name);
    assert.equal(tool.scope, "chat");
    assert.equal(tool.annotations.readOnlyHint, name !== "stop_work_item");
    assert.equal(TOOL_ANNOTATIONS[name].readOnlyHint, name !== "stop_work_item");
  }
  assert.equal(TOOL_ANNOTATIONS.report_job.readOnlyHint, false);
  const { createActions, createSaltClient, createIdentityStore } = pkg;
  const actions = createActions({ client: createSaltClient({ host: "https://example.invalid" }), identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/" });
  const caller = { saltAppId: "1", username: "bot", displayName: "Bot", apiKey: "k", publicKey: "p", privateKey: "x" };
  const handlers = createLocalHandlers({ actions, caller, host: "https://example.invalid" });
  const listed = handlers.listTools().map((t) => t.name);
  for (const name of WORK_TOOL_NAMES) assert.equal(listed.filter((n) => n === name).length, 1, name);
  assert.equal(listed.length, handlers.toolCount);
});

test("salt_me_list_work reads as the owner, labels titles as data, and says plainly when a linked computer may not", async () => {
  const seen = [];
  const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
  let reply = answer(200, { items: [{ kind: "plan", ref: "p1", title: "Get 30 pre-orders" }, { kind: "job", ref: "j1", title: null }], next_cursor: null, counts: {} });
  const me = createMeHandlers({ session: { request: async (method, path) => (seen.push([method, path]), reply) }, readOnly: true, host: "https://example.invalid" });
  const page = await me.callTool("salt_me_list_work", { state: "all" });
  assert.deepEqual(seen[0], ["GET", "/api/v1/work?state=all"]);
  assert.equal(page.items[0].title, `${DATA_LABEL} Get 30 pre-orders`);
  assert.equal(page.items[1].title, null);
  reply = answer(403, { code: "linked_device_restricted", error: "Not allowed." });
  await assert.rejects(me.callTool("salt_me_get_work_item", { kind: "job", ref: "j1" }), /phone-linked computer/);
});

test("salt_me_stop_work_item posts as the owner, is off in read-only, and passes on the next step", async () => {
  const seen = [];
  let reply = { ok: true, status: 202, json: async () => ({ item: { kind: "job", ref: "j1", title: null }, stop: "requested" }) };
  const session = { request: async (method, path) => (seen.push([method, path]), reply) };
  const me = createMeHandlers({ session, host: "https://example.invalid" });
  assert.equal((await me.callTool("salt_me_stop_work_item", { ref: "j1", agent_id: "a-1" })).stop, "requested");
  assert.deepEqual(seen, [["POST", "/api/v1/work/job/j1/stop?agent_id=a-1"]]);
  reply = { ok: false, status: 409, json: async () => ({ code: "not_stoppable", error: "A paid call cannot be called back.", next_step: "Answer the card." }) };
  await assert.rejects(me.callTool("salt_me_stop_work_item", { ref: "paid-1" }), /cannot be called back.*Answer the card/);
  const ro = createMeHandlers({ session, readOnly: true, host: "https://example.invalid" });
  await assert.rejects(ro.callTool("salt_me_stop_work_item", { ref: "j1" }), /read-only|Unknown tool/);
});

test("a guest's refusal carries the next step, on the shared tools and as-me", async () => {
  const request = async () => { throw new Error("Salt API GET /api/v1/work -> 403: Create a free account to do that."); };
  await assert.rejects(runWorkTool("list_work", {}, { request }), /guest account/);
  const reply = { ok: false, status: 403, json: async () => ({ code: "guest_restricted", error: "Create a free account to do that." }) };
  const me = createMeHandlers({ session: { request: async () => reply }, host: "https://example.invalid" });
  for (const [name, args] of [["salt_me_list_work", {}], ["salt_me_get_work_item", { kind: "job", ref: "j" }], ["salt_me_stop_work_item", { ref: "j" }]]) {
    await assert.rejects(me.callTool(name, args), /guest account/);
  }
});

test("report_job (hosted) puts ids and states only, on the reporter's own ref", async () => {
  const { calls, request } = recorder();
  await runWorkTool("report_job", { ref: "job:1", state: "running", chat_id: "c-1", progress: { step: 2, of: 5 }, title: "never sent" }, { request });
  await assert.rejects(runWorkTool("report_job", { ref: "../a", state: "done", chat_id: "c-1" }, { request }));
  await assert.rejects(runWorkTool("report_job", { ref: "a", state: "done" }, { request }));
  assert.deepEqual(calls, [{ method: "PUT", path: "/api/v1/work/job/job%3A1", body: { chat_id: "c-1", state: "running", progress: { step: 2, of: 5 } } }]);
});

test("report_job over OAuth: Salt's refusal is passed on with its next step, and a stop request says to stop", async () => {
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  let reply = () => answer(422, { error: "chat_id is a chat you are a member of.", code: "chat_not_found", next_step: "GET /api/v1/chats lists your chats." });
  const rest = createSaltBearerClient({ host: "https://example.invalid", fetchImpl: async () => reply() });
  const report = () => runKeylessTool("report_job", { ref: "j1", state: "running", chat_id: "c-1" }, { rest, bearerToken: "sat_x" });
  await assert.rejects(report(), /member of\. GET \/api\/v1\/chats lists your chats/);
  reply = () => answer(403, { error: "This agent is paused.", code: "agent_paused" });
  await assert.rejects(report(), (err) => /paused/.test(err.message) && !/permission/.test(err.message));
  reply = () => answer(200, { item: { ref: "j1", state: "running", stop_requested_at: "2027-01-01T00:00:00Z" } });
  assert.match((await report()).next_step, /report the job as stopped/);
  reply = () => answer(200, { item: { ref: "j1", state: "stopped", stop_requested_at: "2027-01-01T00:00:00Z" } });
  assert.equal((await report()).next_step, undefined);
});

test("the hosted server's api-key path lists report_job and reports as that agent", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([init.method, new URL(url).pathname, init.headers["api-key"]]);
    return new Response(JSON.stringify({ item: { kind: "job", ref: "j1" } }), { status: 201 });
  };
  const server = createApp({ host: "https://example.invalid", fetchImpl }).listen(0);
  try {
    const client = new Client({ name: "agent", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
      requestInit: { headers: { "X-Salt-Api-Key": "k1", "X-Salt-App-Id": "a1" } },
    }));
    assert.ok((await client.listTools()).tools.some((t) => t.name === "report_job"));
    const result = await client.callTool({ name: "report_job", arguments: { ref: "j1", state: "done", chat_id: "c-1" } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(seen, [["PUT", "/api/v1/work/job/j1", "k1"]]);
    await client.close();
  } finally {
    server.close();
  }
});

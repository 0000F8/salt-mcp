// list_work and get_work_item (src/work-tools.mjs): paths as salt-api's WorkController routes them, on the local and hosted servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "salt-agent-sdk";
import { WORK_TOOL_NAMES, runWorkTool } from "../src/work-tools.mjs";
import { TOOL_ANNOTATIONS } from "../src/annotations.mjs";
import { KEYLESS_TOOLS } from "../src/keyless-tools.mjs";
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

test("both are read-only, on the hosted catalog with chat scope, and listed once locally", () => {
  for (const name of WORK_TOOL_NAMES) {
    const tool = KEYLESS_TOOLS.find((t) => t.name === name);
    assert.ok(tool, name);
    assert.equal(tool.scope, "chat");
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(TOOL_ANNOTATIONS[name].readOnlyHint, true);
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

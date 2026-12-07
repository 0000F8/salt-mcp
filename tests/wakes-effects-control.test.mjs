// Behaviour of the 15 wake, effect and room-control actions as salt-mcp exposes them:
// each is executed through the real SDK createActions() with a stubbed fetch, and the
// method, path and body that reach the wire are asserted.
import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "salt-agent-sdk";
import { TOOL_ANNOTATIONS } from "../src/annotations.mjs";

const { createSaltClient, createIdentityStore, createActions } = pkg;

function build() {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url).replace("https://salt.test", ""), method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => ({}), text: async () => "{}" };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  return { calls, actions };
}
const caller = { id: "a1", apiKey: "k" };
const ctx = { mainChatId: "c1" };

const CASES = [
  ["chat_delegations_list", { chat_id: "c1", before: "m9", limit: 20 }, "GET", "/api/v1/chats/c1/delegations?before=m9&limit=20"],
  ["wake_create", { agent_id: "a1", in_seconds: 90 }, "POST", "/api/v1/wakes", { chat_id: "c1", agent_id: "a1", in_seconds: 90 }],
  ["wake_list", { chat_id: "c1" }, "GET", "/api/v1/wakes?chat_id=c1"],
  ["wake_get", { id: "w1" }, "GET", "/api/v1/wakes/w1"],
  ["wake_cancel", { id: "w1" }, "DELETE", "/api/v1/wakes/w1"],
  ["effect_list", { chat_id: "c1", queue: "adjudication" }, "GET", "/api/v1/effects?chat_id=c1&queue=adjudication"],
  ["effect_get", { id: "e1" }, "GET", "/api/v1/effects/e1"],
  ["effect_adjudicate", { id: "e1", outcome: "resend", resend_key: "k2" }, "POST", "/api/v1/effects/e1/adjudicate", { outcome: "resend", resend_key: "k2" }],
  ["room_control_get", { chat_id: "c1" }, "GET", "/api/v1/chats/c1/control"],
  ["room_pause", { chat_id: "c1" }, "POST", "/api/v1/chats/c1/control/pause"],
  ["room_resume", { chat_id: "c1" }, "POST", "/api/v1/chats/c1/control/resume"],
  ["room_stop", { chat_id: "c1" }, "POST", "/api/v1/chats/c1/control/stop"],
  ["room_steer", { chat_id: "c1", agent_id: "a2" }, "POST", "/api/v1/chats/c1/control/steer"],
  ["room_pause", { team_id: "t1" }, "POST", "/api/v1/agent_groups/t1/control/pause"],
  ["room_set_media_quota", { chat_id: "c1", media_daily_quota: 5 }, "PATCH", "/api/v1/chats/c1", { media_daily_quota: 5 }],
  ["room_set_state_folder", { chat_id: "c1", state_folder_id: "f9" }, "PATCH", "/api/v1/chats/c1", { state_folder_id: "f9" }],
  ["wake_create", { agent_id: "a1", in_seconds: 60, repeat_clock: { time: "20:00", days: ["tue"], tz: "Europe/Berlin" } }, "POST", "/api/v1/wakes", { chat_id: "c1", agent_id: "a1", in_seconds: 60, repeat_rule: { clock: { time: "20:00", days: ["tue"], tz: "Europe/Berlin" } } }],
];

for (const [name, input, method, path, body] of CASES) {
  test(`${name} reaches ${method} ${path}`, async () => {
    const { calls, actions } = build();
    await actions.execute(name, input, caller, ctx);
    calls.splice(0, calls.length, ...calls.filter((c) => c.url !== "/api/v1/events"));assert.equal(calls.length, 1);
    assert.equal(calls[0].method, method);
    assert.equal(calls[0].url, path);
    if (body) assert.deepEqual(calls[0].body, body);
  });
}

test("effect_record and room_control_update are annotated and reach their routes", async () => {
  const { calls, actions } = build();
  await actions.execute("effect_record", { chat_id: "c1", effect_key: "p1", channel: "x", kind: "post", state: "reported" }, caller, ctx);
  await actions.execute("room_control_update", { chat_id: "c1", wake_acl: "members" }, caller, ctx);
  calls.splice(0, calls.length, ...calls.filter((c) => c.url !== "/api/v1/events"));
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ["POST /api/v1/effects", "PATCH /api/v1/chats/c1/control"]);
  for (const n of ["effect_record", "room_control_update", "room_steer"]) assert.ok(TOOL_ANNOTATIONS[n], n);
});

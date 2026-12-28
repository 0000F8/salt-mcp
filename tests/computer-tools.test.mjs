import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "salt-agent-sdk";
import { KEYLESS_TOOLS, keylessToolsForScopes, runKeylessTool } from "../src/keyless-tools.mjs";
import { SaltBearerApiError } from "../src/salt-bearer-client.mjs";

const SESSION = "11111111-1111-4111-8111-111111111111";
const CHAT = "22222222-2222-4222-8222-222222222222";
const NAMES = ["list_computers", "request_computer", "get_computer_session", "run_computer_task", "stop_computer_session", "withdraw_computer_request"];

const listed = (scopes) => keylessToolsForScopes(scopes).map((t) => t.name).filter((n) => NAMES.includes(n)).sort();

test("computer tools show only with the computer scope; running a task also needs chat", () => {
  assert.deepEqual(listed(["chat", "money"]), []);
  assert.deepEqual(listed(["computer"]), NAMES.filter((n) => n !== "run_computer_task").sort());
  assert.deepEqual(listed(["chat", "computer"]), [...NAMES].sort());
  assert.equal(KEYLESS_TOOLS.filter((t) => t.scope === "computer").length, NAMES.length);
});

function fakeRest(routes, calls = []) {
  return {
    calls,
    async rawRequest(_token, method, path, body) {
      calls.push({ method, path, body });
      const route = routes[`${method} ${path}`];
      if (!route) throw new SaltBearerApiError(method, path, 403, { error: "You have no active device mandate for this device." });
      return route;
    },
  };
}

const { generateKeypair, decrypt } = pkg;

test("run_computer_task sends one encrypted task at last_seq + 1 and does not claim it ran", async () => {
  const device = await generateKeypair("pass");
  const rest = fakeRest({
    [`GET /api/v1/device_sessions/${SESSION}`]: { id: SESSION, status: "active", chat: { id: CHAT, readers: { ids: ["d1"], open: false } } },
    [`POST /api/v1/device_sessions/${SESSION}/reattach`]: { session: {}, last_seq: 4 },
    [`GET /api/v1/chats/${CHAT}`]: { session: { users: [{ id: "d1", public_key: device.publicKey }] } },
    "POST /api/v1/messages": { id: "m1" },
  });
  const out = await runKeylessTool("run_computer_task", { session_id: SESSION, goal: "Open the calendar" }, { rest, bearerToken: "t" });
  assert.equal(out.sent, true);
  assert.equal(out.confirmed, false);
  assert.equal(out.seq, 5);
  const posted = rest.calls.at(-1).body;
  assert.equal(posted.chat_id, CHAT);
  assert.ok(!posted.message.includes("calendar"));
  const data = await decrypt(posted.message, device.privateKey, "pass");
  assert.match(data, new RegExp(`^\\[\\[SALT-DEVICE v=1 id=\\S+ seq=5 op=task session=${SESSION}`));
  assert.match(data, /Open the calendar/);
});

test("run_computer_task sends nothing to a session that is not active", async () => {
  const rest = fakeRest({ [`GET /api/v1/device_sessions/${SESSION}`]: { id: SESSION, status: "requested" } });
  await assert.rejects(runKeylessTool("run_computer_task", { session_id: SESSION, goal: "x" }, { rest, bearerToken: "t" }), /requested, not active/);
  assert.equal(rest.calls.length, 1);
});

test("stop and withdraw call their own routes, and a refusal keeps salt-api's sentence", async () => {
  const rest = fakeRest({
    [`POST /api/v1/device_sessions/${SESSION}/stop`]: { id: SESSION, status: "ended", chat: { id: CHAT } },
    [`DELETE /api/v1/device_sessions/${SESSION}`]: { id: SESSION, status: "ended" },
  });
  const stopped = await runKeylessTool("stop_computer_session", { session_id: SESSION }, { rest, bearerToken: "t" });
  assert.equal(stopped.session.chat, undefined);
  await runKeylessTool("withdraw_computer_request", { session_id: SESSION }, { rest, bearerToken: "t" });
  await assert.rejects(runKeylessTool("request_computer", { computer_id: CHAT }, { rest, bearerToken: "t" }), /no active device mandate/);
  await assert.rejects(runKeylessTool("stop_computer_session", { session_id: "../agents" }, { rest, bearerToken: "t" }), /must be a Salt id/);
});

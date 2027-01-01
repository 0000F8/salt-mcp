import { createApiKeyRequest } from "../src/room-tools.mjs";
// Unit tests for src/plan-tools.mjs -- the goal-plan tools shared by the local and hosted servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAN_TOOL_METADATA, PLAN_TOOL_NAMES, runPlanTool, toPlanMcpTools } from "../src/plan-tools.mjs";
import { KEYLESS_TOOLS } from "../src/keyless-tools.mjs";

const P1 = "11111111-1111-4111-8111-111111111111";

function recorder(answer = { ok: true }) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    return answer;
  };
  return { calls, request };
}

test("six plan tools, annotated, and the hosted catalog has them all", () => {
  assert.equal(PLAN_TOOL_NAMES.size, 7);
  for (const tool of toPlanMcpTools()) assert.equal(tool.annotations.title, tool.title);
  for (const meta of PLAN_TOOL_METADATA) {
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) assert.equal(typeof meta.annotations[hint], "boolean", `${meta.name}.${hint}`);
    assert.ok(KEYLESS_TOOLS.some((t) => t.name === meta.name), meta.name);
  }
  assert.match(PLAN_TOOL_METADATA.find((m) => m.name === "salt_plan_list").description, /how you reach it is yours/);
});

test("list returns only plans I run, as grantee", async () => {
  const { calls, request } = recorder({ mandates: [{ id: "a", strategy: { goal: "g" } }, { id: "b", strategy: null }] });
  const out = await runPlanTool("salt_plan_list", { status: "active" }, { request });
  assert.equal(calls[0].path, "/api/v1/mandates?role=grantee&status=active");
  assert.deepEqual(out.plans.map((p) => p.id), ["a"]);
});

test("change sends every key given, untouched, with the version", async () => {
  const { calls, request } = recorder();
  const changes = { targets: [{ metric: "m", target: 5 }], budget: { amount: "10", currency: "USD", period: "month" }, pace: "careful" };
  await runPlanTool("salt_plan_change", { plan_id: P1, version: 3, changes }, { request });
  assert.deepEqual(calls[0], { method: "PATCH", path: `/api/v1/mandates/${P1}`, body: { version: 3, strategy: changes } });
});

test("change can move only the term", async () => {
  const { calls, request } = recorder();
  await runPlanTool("salt_plan_change", { plan_id: P1, version: 3, days: 30 }, { request });
  assert.deepEqual(calls[0].body, { version: 3, days: 30 });
});

test("propose, drop_steps, request_change and get build the documented calls", async () => {
  const { calls, request } = recorder();
  const run = (name, input) => runPlanTool(name, input, { request });
  await run("salt_plan_propose", { grantor_id: P1, strategy: { goal: "g" }, replaces: "strat_1", goal_message_id: "m9", plan_id: "p9" });
  await run("salt_plan_drop_steps", { plan_id: P1, version: 2, steps: [1] });
  await run("salt_plan_request_change", { plan_id: P1, capability: "profile.post", reason: "why" });
  await run("salt_plan_get", { plan_id: P1 });
  assert.deepEqual(calls[0].body, { grantor_id: P1, strategy: { goal: "g" }, capabilities: [], replaces: "strat_1", goal_message_id: "m9", plan_id: "p9" });
  assert.deepEqual(calls[1].body, { version: 2, strategy: { drop_steps: [1] } });
  assert.deepEqual(calls[2], { method: "POST", path: `/api/v1/mandates/${P1}/tune_requests`, body: { mode_change: { capability: "profile.post", mode: "notify" }, reason: "why" } });
  assert.equal(calls[3].path, `/api/v1/mandates/${P1}/summary`);
});

test("a request can carry another goal or a locked change, with a new end date", async () => {
  const { calls, request } = recorder();
  await runPlanTool("salt_plan_request_change", { plan_id: P1, changes: { goal: "new" }, days: 10, reason: "r" }, { request });
  await runPlanTool("salt_plan_request_change", { plan_id: P1, expires_at: "2027-01-01T00:00:00Z", reason: "r" }, { request });
  assert.deepEqual(calls[0].body, { reason: "r", strategy: { goal: "new" }, days: 10 });
  assert.deepEqual(calls[1].body, { reason: "r", strategy: {}, expires_at: "2027-01-01T00:00:00Z" });
});

test("progress_signal posts strategy_id and kind, nothing else", async () => {
  const { calls, request } = recorder();
  await runPlanTool("salt_plan_progress_signal", { plan_id: P1, strategy_id: "s1", kind: "commitment" }, { request });
  assert.deepEqual(calls[0], { method: "POST", path: `/api/v1/mandates/${P1}/progress_signal`, body: { strategy_id: "s1", kind: "commitment" } });
  await assert.rejects(runPlanTool("salt_plan_progress_signal", { plan_id: P1, kind: "step" }, { request }), /strategy_id is required/);
  assert.equal(calls.length, 1);
});

test("bad input is refused before any call", async () => {
  const { calls, request } = recorder();
  const run = (name, input) => runPlanTool(name, input, { request });
  await assert.rejects(run("salt_plan_change", { plan_id: "../x", version: 1, changes: { pace: "careful" } }), /plain Salt id/);
  await assert.rejects(run("salt_plan_change", { plan_id: P1, changes: { pace: "careful" } }), /version is required/);
  await assert.rejects(run("salt_plan_change", { plan_id: P1, version: 1, changes: {} }), /at least one key/);
  await assert.rejects(run("salt_plan_request_change", { plan_id: P1, reason: "r" }), /either capability/);
  assert.equal(calls.length, 0);
});

test("propose sends ask_first only when it is set, and hands back the proposed plan", async () => {
  const answer = { status: "proposed", approved_by: null, started: false };
  const { calls, request } = recorder(answer);
  const plan = { grantor_id: P1, strategy: { goal: "g" }, goal_message_id: "m9" };
  const out = await runPlanTool("salt_plan_propose", { ...plan, ask_first: true }, { request });
  await runPlanTool("salt_plan_propose", plan, { request });
  await runPlanTool("salt_plan_propose", { ...plan, ask_first: false }, { request });
  assert.deepEqual(out, answer);
  assert.equal(calls[0].body.ask_first, true);
  assert.ok(!("ask_first" in calls[1].body));
  assert.ok(!("ask_first" in calls[2].body));
  const schema = toPlanMcpTools().find((t) => t.name === "salt_plan_propose").inputSchema;
  assert.equal(schema.properties.ask_first.type, "boolean");
});

test("the two 409s of a waiting change request carry what to do next", async () => {
  let body = {
    error: "Dana has not answered your request to change this yet. Nothing was changed.",
    code: "tune_request_pending", fields: ["pace"], request_id: "r1", next_step: "Wait for the answer.",
  };
  const request = createApiKeyRequest({ host: "https://example.invalid", apiKey: "k", fetchImpl: async () => new Response(JSON.stringify(body), { status: 409, headers: { "Content-Type": "application/json" } }) });
  await assert.rejects(runPlanTool("salt_plan_change", { plan_id: P1, version: 1, changes: { pace: "careful" } }, { request }), /Nothing was changed\. .*withdraw_tune_request \(request_id r1\)/);
  body = { error: "This plan changed while you were asking. Read it again and ask again.", code: "plan_changed" };
  await assert.rejects(runPlanTool("salt_plan_request_change", { plan_id: P1, changes: { pace: "careful" }, reason: "r" }, { request }), /salt_plan_get/);
});

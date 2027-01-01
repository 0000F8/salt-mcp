// withdraw_mandate, withdraw_tune_request, withdraw_access_request, cancel_transfer_request (src/takeback-tools.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { TAKEBACK_TOOL_NAMES, OWN_KEY_NEXT, runTakebackTool } from "../src/takeback-tools.mjs";
import { KEYLESS_TOOLS, runKeylessTool } from "../src/keyless-tools.mjs";
import { createSaltBearerClient } from "../src/salt-bearer-client.mjs";
import { createApiKeyRequest } from "../src/room-tools.mjs";
import { TOOL_ANNOTATIONS } from "../src/annotations.mjs";

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("each calls its route with the account's own key and no act-for header", async () => {
  const seen = [];
  const request = createApiKeyRequest({ host: "https://example.invalid", apiKey: "k", fetchImpl: async (url, init) => (seen.push([init.method, new URL(url).pathname, init.body, Object.keys(init.headers).sort()]), reply(200, {})) });
  await runTakebackTool("withdraw_mandate", { mandate_id: "m1" }, { request });
  await runTakebackTool("withdraw_access_request", { access_request_id: "a1" }, { request });
  await runTakebackTool("cancel_transfer_request", { transfer_request_id: "t1" }, { request });
  await assert.rejects(runTakebackTool("withdraw_mandate", { mandate_id: "../x" }, { request }));
  assert.deepEqual(seen, [
    ["POST", "/api/v1/mandates/m1/withdraw", undefined, ["api-key"]],
    ["POST", "/api/v1/access_requests/a1/withdraw", undefined, ["api-key"]],
    ["PATCH", "/api/v1/transfer_requests/t1", '{"status":"Cancelled"}', ["Content-Type", "api-key"]],
  ]);
});

test("404 and 409 say what to do next; a connected app is told to use the account's own key", async () => {
  let next = () => reply(404, { error: "Not found." });
  const rest = createSaltBearerClient({ host: "https://example.invalid", fetchImpl: async () => next() });
  const run = () => runKeylessTool("withdraw_mandate", { mandate_id: "m1" }, { rest, bearerToken: "sat_x" });
  await assert.rejects(run(), /Only the account that filed it/);
  next = () => reply(409, { error: "This was already answered (active).", next_step: "Only the person can end it." });
  await assert.rejects(run(), /already answered \(active\)\. Only the person can end it\./);
  next = () => reply(403, { error: "Connected apps can't do that." });
  await assert.rejects(run(), (err) => err.message.includes(OWN_KEY_NEXT) && !/permission/.test(err.message));
});

test("withdraw_tune_request posts both ids, is allowed a connected app's words on 404", async () => {
  const seen = [];
  let answer = reply(200, { id: "m1", tune_request: null });
  const fetchImpl = async (url, init) => (seen.push([init.method, new URL(url).pathname]), answer);
  const request = createApiKeyRequest({ host: "https://example.invalid", apiKey: "k", fetchImpl });
  await runTakebackTool("withdraw_tune_request", { mandate_id: "m1", request_id: "r1" }, { request });
  assert.deepEqual(seen, [["POST", "/api/v1/mandates/m1/tune_requests/r1/withdraw"]]);
  await assert.rejects(runTakebackTool("withdraw_tune_request", { mandate_id: "m1", request_id: "../x" }, { request }), /request_id must be/);
  await assert.rejects(runTakebackTool("withdraw_tune_request", { mandate_id: "m1" }, { request }), /request_id must be/);
  answer = reply(404, { error: "That request is no longer waiting.", code: "request_not_open" });
  await assert.rejects(runTakebackTool("withdraw_tune_request", { mandate_id: "m1", request_id: "r1" }, { request }), /no longer waiting\. .*tune_request\./);
});

test("all four are writes, annotated alike on both catalogs", () => {
  for (const name of TAKEBACK_TOOL_NAMES) {
    const tool = KEYLESS_TOOLS.find((t) => t.name === name);
    assert.equal(tool.scope, name === "cancel_transfer_request" ? "money" : "chat");
    const { title, ...hints } = TOOL_ANNOTATIONS[name];
    assert.equal(title, tool.title);
    assert.deepEqual(hints, tool.annotations);
  }
});

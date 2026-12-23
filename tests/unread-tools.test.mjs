// Behaviour of the four unread actions (SDK 0.45.0, Salt 0.275.0) as salt-mcp exposes them: each is executed
// through the real SDK createActions() with a stubbed fetch, and the method, path and body that reach the wire
// are asserted. Response bodies are copied from salt-api's chats controller (#unread, #mark_read, #archive, #mute).
import { test } from "node:test";
import assert from "node:assert/strict";
import pkg from "salt-agent-sdk";
import { TOOL_ANNOTATIONS } from "../src/annotations.mjs";

const { createSaltClient, createIdentityStore, createActions } = pkg;

const BODIES = {
  "GET /api/v1/chats/unread": { per_chat: { c1: 3, c2: 1 }, total: 3, muted_chat_ids: ["c2"] },
  "POST /api/v1/chats/c1/read": { chat_id: "c1", last_read_message_id: "m9" },
  "POST /api/v1/chats/c1/archive": { chat_id: "c1", archived_at: "2026-12-23T10:00:00.000Z" },
  "POST /api/v1/chats/c1/mute": { chat_id: "c1", muted: true },
};

function build() {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const path = String(url).replace("https://salt.test", "");
    calls.push({ url: path, method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    const body = BODIES[`${opts?.method} ${path}`] ?? {};
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  const wire = () => calls.filter((c) => c.url !== "/api/v1/events");
  return { wire, actions };
}
const caller = { id: "a1", apiKey: "k" };
const ctx = { mainChatId: "c1" };

const CASES = [
  ["unread_get", {}, "GET", "/api/v1/chats/unread", undefined],
  ["chat_mark_read", {}, "POST", "/api/v1/chats/c1/read", {}],
  ["chat_set_archived", { archived: true }, "POST", "/api/v1/chats/c1/archive", { archived: true }],
  ["chat_set_archived", { chat_id: "c1", archived: false }, "POST", "/api/v1/chats/c1/archive", { archived: false }],
  ["chat_set_muted", { muted: true }, "POST", "/api/v1/chats/c1/mute", { muted: true }],
  ["chat_set_muted", { chat_id: "c1", muted: false }, "POST", "/api/v1/chats/c1/mute", { muted: false }],
];

for (const [name, input, method, path, body] of CASES) {
  test(`${name} ${JSON.stringify(input)} reaches ${method} ${path}`, async () => {
    const { wire, actions } = build();
    const result = await actions.execute(name, input, caller, ctx);
    assert.equal(wire().length, 1);
    assert.equal(wire()[0].method, method);
    assert.equal(wire()[0].url, path);
    assert.deepEqual(wire()[0].body, body);
    if (BODIES[`${method} ${path}`]) assert.deepEqual(result, BODIES[`${method} ${path}`]);
  });
}

test("archive and mute refuse a missing or non-boolean state before any request (never a toggle)", async () => {
  const { wire, actions } = build();
  await assert.rejects(() => actions.execute("chat_set_archived", {}, caller, ctx), /archived must be true or false/);
  await assert.rejects(() => actions.execute("chat_set_muted", { muted: "yes" }, caller, ctx), /muted must be true or false/);
  assert.equal(wire().length, 0);
});

test("the four tools are annotated with the right read/write hints and require the explicit boolean", () => {
  const { actions } = build();
  assert.equal(TOOL_ANNOTATIONS.unread_get.readOnlyHint, true);
  for (const n of ["chat_mark_read", "chat_set_archived", "chat_set_muted"]) {
    assert.equal(TOOL_ANNOTATIONS[n].readOnlyHint, false, n);
    assert.equal(TOOL_ANNOTATIONS[n].idempotentHint, true, n);
    assert.equal(TOOL_ANNOTATIONS[n].destructiveHint, false, n);
  }
  const def = (n) => actions.definitions.find((d) => d.name === n);
  assert.deepEqual(def("chat_set_archived").schema.required, ["archived"]);
  assert.deepEqual(def("chat_set_muted").schema.required, ["muted"]);
});

// Notification settings (SDK 0.45.0): grid cells and the two masters.
const SETTINGS_BODY = { categories: { chats: { in_app: true, push: false, email: true } }, notify_messages: false, notify_emails: true, critical_always_in_bell: true };

test("notification_settings_get and _set reach /activity/settings with the named cells", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url).replace("https://salt.test", ""), method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => SETTINGS_BODY, text: async () => JSON.stringify(SETTINGS_BODY) };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  assert.deepEqual(await actions.execute("notification_settings_get", {}, caller, ctx), SETTINGS_BODY);
  await actions.execute("notification_settings_set", { categories: { chats: { push: false }, money: { email: false } } }, caller, ctx);
  const wire = calls.filter((c) => c.url !== "/api/v1/events");
  assert.deepEqual(wire.map((c) => `${c.method} ${c.url}`), ["GET /api/v1/activity/settings", "PATCH /api/v1/activity/settings"]);
  assert.deepEqual(wire[1].body, { categories: { chats: { push: false }, money: { email: false } } });
  await assert.rejects(() => actions.execute("notification_settings_set", { categories: { chats: { push: "no" } } }, caller, ctx), /chats\.push must be true or false/);
  await assert.rejects(() => actions.execute("notification_settings_set", {}, caller, ctx), TypeError);
  assert.equal(calls.filter((c) => c.url !== "/api/v1/events").length, 2, "refused calls sent nothing");
});

test("notification_masters_set posts only the masters named, as real booleans", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url).replace("https://salt.test", ""), method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    const body = { id: "a1", notify_messages: false, notify_emails: true };
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  assert.deepEqual(await actions.execute("notification_masters_set", { notify_messages: false }, caller, ctx), { notify_messages: false, notify_emails: true, notification_sound: true });
  const wire = calls.filter((c) => c.url !== "/api/v1/events");
  assert.equal(wire.length, 1);
  assert.equal(wire[0].method, "POST");
  assert.equal(wire[0].url, "/api/v1/account");
  assert.deepEqual(wire[0].body, { notify_messages: false });
  await assert.rejects(() => actions.execute("notification_masters_set", {}, caller, ctx), /notifyMessages, notifyEmails and\/or notificationSound/);
  await assert.rejects(() => actions.execute("notification_masters_set", { notify_emails: "off" }, caller, ctx), /notifyEmails must be true or false/);
});

test("the notification settings tools are annotated, the read one read-only and the writes idempotent", () => {
  assert.equal(TOOL_ANNOTATIONS.notification_settings_get.readOnlyHint, true);
  for (const n of ["notification_settings_set", "notification_masters_set"]) {
    assert.equal(TOOL_ANNOTATIONS[n].readOnlyHint, false, n);
    assert.equal(TOOL_ANNOTATIONS[n].idempotentHint, true, n);
  }
});

test("notification_masters_set sends notification_sound; push_mentions/push_replies go under chats only (SDK 0.46.0)", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url).replace("https://salt.test", ""), method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : undefined });
    const body = { id: "a1", notify_messages: true, notify_emails: true, notification_sound: false };
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  assert.deepEqual(await actions.execute("notification_masters_set", { notification_sound: false }, caller, ctx), { notify_messages: true, notify_emails: true, notification_sound: false });
  await actions.execute("notification_settings_set", { categories: { chats: { push_mentions: false, push_replies: true } } }, caller, ctx);
  const wire = calls.filter((c) => c.url !== "/api/v1/events");
  assert.deepEqual(wire[0].body, { notification_sound: false });
  assert.deepEqual(wire[1].body, { categories: { chats: { push_mentions: false, push_replies: true } } });
  await assert.rejects(() => actions.execute("notification_settings_set", { categories: { money: { push_mentions: false } } }, caller, ctx), /exists only under chats/);
  assert.equal(calls.filter((c) => c.url !== "/api/v1/events").length, 2, "the refused call sent nothing");
});

test("account_verify_email POSTs /account/verify_email, is annotated, and its text says an agent cannot click the link", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url).replace("https://salt.test", ""), method: opts?.method });
    return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => ({ sent: true }), text: async () => '{"sent":true}' };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  assert.deepEqual(await actions.execute("account_verify_email", {}, caller, ctx), { sent: true });
  assert.deepEqual(calls.filter((c) => c.url !== "/api/v1/events"), [{ url: "/api/v1/account/verify_email", method: "POST" }]);
  assert.match(actions.definitions.find((d) => d.name === "account_verify_email").description, /cannot do that step unless you can read that inbox/);
  assert.equal(TOOL_ANNOTATIONS.account_verify_email.readOnlyHint, false);
  assert.equal(TOOL_ANNOTATIONS.account_verify_email.destructiveHint, false);
});

test("account_verify_email refusals carry the server's code and say what to do next in the tool error text", async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/events")) return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => ({}), text: async () => "{}" };
    const body = { error: "Wait before asking again.", code: "resend_too_soon", retry_after: 41 };
    return { ok: false, status: 429, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  await assert.rejects(() => actions.execute("account_verify_email", {}, caller, ctx), (e) => e.reason === "rate_limited" && e.retryAfterSeconds === 41 && /Do not retry before 41 seconds/.test(e.message));
});

test("account_verify_email: a 409 email_change_pending says to finish or cancel the pending change", async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/events")) return { ok: true, status: 200, headers: { get: () => undefined }, json: async () => ({}), text: async () => "{}" };
    const body = { error: "An email change is pending.", code: "email_change_pending" };
    return { ok: false, status: 409, headers: { get: () => undefined }, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const client = createSaltClient({ host: "https://salt.test", fetchImpl });
  const actions = createActions({ client, identities: createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/", walletMasterKey: "x" });
  await assert.rejects(() => actions.execute("account_verify_email", {}, caller, ctx), (e) => e.reason === "email_change_pending" && /Finish the change .* or cancel it/.test(e.message));
});

// Unit tests for src/posts-tools.mjs -- the posts tools shared by the local and hosted servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { POSTS_TOOL_METADATA, POSTS_TOOL_NAMES, runPostsTool, toPostsMcpTools } from "../src/posts-tools.mjs";
import { KEYLESS_TOOLS } from "../src/keyless-tools.mjs";
import { TOOL_ANNOTATIONS } from "../src/annotations.mjs";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

function recorder(answer = { ok: true }) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    return answer;
  };
  return { calls, request };
}

test("seventeen tools, each annotated with title and all four hints, none with a dot in its name", () => {
  assert.equal(POSTS_TOOL_NAMES.size, 17);
  for (const meta of POSTS_TOOL_METADATA) {
    assert.match(meta.name, /^salt_[a-z_]+$/);
    assert.ok(meta.description.length > 30);
    assert.equal(meta.inputSchema.type, "object");
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) assert.equal(typeof meta.annotations[hint], "boolean", `${meta.name}.${hint}`);
  }
  for (const tool of toPostsMcpTools()) assert.equal(tool.annotations.title, tool.title);
});

test("reads are read-only, delete is the one destructive tool, creates are not idempotent", () => {
  const by = Object.fromEntries(POSTS_TOOL_METADATA.map((m) => [m.name, m.annotations]));
  for (const n of ["salt_posts_get", "salt_posts_thread", "salt_posts_feed", "salt_posts_list_by_account", "salt_posts_list_drafts"]) assert.equal(by[n].readOnlyHint, true, n);
  assert.deepEqual(POSTS_TOOL_METADATA.filter((m) => m.annotations.destructiveHint).map((m) => m.name), ["salt_posts_delete"]);
  for (const n of ["salt_posts_create", "salt_posts_reply", "salt_posts_schedule", "salt_posts_article"]) assert.equal(by[n].idempotentHint, false, n);
});

test("create, reply and schedule POST /api/v1/posts with the contract's body", async () => {
  const { calls, request } = recorder();
  await runPostsTool("salt_posts_create", { body: "hi", quote_of_id: P2, idempotency_key: "k" }, { request });
  await runPostsTool("salt_posts_reply", { in_reply_to_id: P1, body: "re", attachments: [{ url: "https://x.test/a.png" }] }, { request });
  await runPostsTool("salt_posts_schedule", { scheduled_at: "2027-01-01T09:00:00Z", body: "later" }, { request });
  assert.deepEqual(calls[0], { method: "POST", path: "/api/v1/posts", body: { body: "hi", quote_of_id: P2, idempotency_key: "k" } });
  assert.deepEqual(calls[1].body, { body: "re", in_reply_to_id: P1, attachments: [{ url: "https://x.test/a.png" }] });
  assert.deepEqual(calls[2].body, { body: "later", scheduled_at: "2027-01-01T09:00:00Z" });
});

test("edit, delete, repost, react, save, follow and their undo use the right verbs and paths", async () => {
  const { calls, request } = recorder();
  const run = (name, input) => runPostsTool(name, input, { request });
  await run("salt_posts_edit", { post_id: P1, body: "new" });
  await run("salt_posts_delete", { post_id: P1 });
  await run("salt_posts_repost", { post_id: P1 });
  await run("salt_posts_repost", { post_id: P1, undo: true });
  await run("salt_posts_react", { post_id: P1, emoji: "\u{1F44D}" });
  await run("salt_posts_react", { post_id: P1, emoji: "\u{1F44D}", undo: true });
  await run("salt_posts_save", { post_id: P1 });
  await run("salt_posts_save", { post_id: P1, undo: true });
  await run("salt_accounts_follow", { handle: "@ada" });
  await run("salt_accounts_unfollow", { handle: "ada" });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      `PATCH /api/v1/posts/${P1}`, `DELETE /api/v1/posts/${P1}`,
      `POST /api/v1/posts/${P1}/repost`, `DELETE /api/v1/posts/${P1}/repost`,
      `PUT /api/v1/posts/${P1}/reactions/%F0%9F%91%8D`, `DELETE /api/v1/posts/${P1}/reactions/%F0%9F%91%8D`,
      `PUT /api/v1/posts/${P1}/save`, `DELETE /api/v1/posts/${P1}/save`,
      "POST /api/v1/accounts/ada/follow", "DELETE /api/v1/accounts/ada/follow",
    ],
  );
});

test("reads: get, thread with sort and cursor, following and global feed, account tabs", async () => {
  const { calls, request } = recorder();
  const run = (name, input) => runPostsTool(name, input, { request });
  await run("salt_posts_get", { post_id: P1 });
  await run("salt_posts_get", { post_id: P1, include_top_reply: true });
  await run("salt_posts_thread", { post_id: P1, sort: "newest", cursor: "c1" });
  await run("salt_posts_feed", {});
  await run("salt_posts_feed", { cursor: "c2" });
  await run("salt_posts_feed", { scope: "global", cursor: "c3" });
  await run("salt_posts_list_by_account", { handle: "ada", tab: "replies" });
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [`GET /api/v1/posts/${P1}`, `GET /api/v1/posts/${P1}?include=top_reply`, `GET /api/v1/posts/${P1}/thread?sort=newest&cursor=c1`, "GET /api/v1/feed", "GET /api/v1/feed?cursor=c2", "GET /api/v1/posts?scope=global&cursor=c3", "GET /api/v1/accounts/ada/posts?tab=replies"],
  );
});

test("bad ids and handles are refused locally, before any request", async () => {
  const { calls, request } = recorder();
  await assert.rejects(() => runPostsTool("salt_posts_get", { post_id: "../etc" }, { request }), /post id/);
  await assert.rejects(() => runPostsTool("salt_posts_reply", { body: "x" }, { request }), /in_reply_to_id is required/);
  await assert.rejects(() => runPostsTool("salt_posts_schedule", { body: "x" }, { request }), /scheduled_at/);
  await assert.rejects(() => runPostsTool("salt_posts_react", { post_id: P1 }, { request }), /emoji/);
  await assert.rejects(() => runPostsTool("salt_accounts_follow", { handle: "a/b" }, { request }), /handle/);
  await assert.rejects(() => runPostsTool("salt_nope", {}, { request }), /not a posts tool/);
  assert.equal(calls.length, 0);
});

test("the server's structured refusal reaches the caller untouched", async () => {
  const refusal = new Error('404 {"error":{"code":"posts_v2_not_enabled"}}');
  const request = async () => { throw refusal; };
  await assert.rejects(() => runPostsTool("salt_posts_get", { post_id: P1 }, { request }), (e) => e === refusal);
});

test("the hosted OAuth catalog carries all seventeen at chat scope, and every SDK twin is annotated", () => {
  for (const name of POSTS_TOOL_NAMES) {
    const tool = KEYLESS_TOOLS.find((t) => t.name === name);
    assert.ok(tool, `${name} is in the keyless catalog`);
    assert.equal(tool.scope, "chat");
  }
  for (const action of ["posts_create", "posts_reply", "posts_schedule", "posts_edit", "posts_delete", "posts_repost", "posts_react", "posts_save", "posts_get", "posts_thread", "posts_feed", "posts_list_by_account", "accounts_follow", "accounts_unfollow", "posts_article", "posts_publish", "posts_list_drafts"]) {
    assert.ok(TOOL_ANNOTATIONS[action], `${action} is annotated`);
  }
});

test("the SDK carries the matching actions, and the local server lists the salt_ tools once", async () => {
  const require = createRequire(import.meta.url);
  const sdk = require("salt-agent-sdk");
  const actions = sdk.createActions({ client: sdk.createSaltClient({ host: "https://example.invalid" }), identities: sdk.createIdentityStore(), pgpPassphrase: "x", publicWebhookUrl: "https://example.invalid/" });
  const names = new Set(actions.definitions.map((d) => d.name));
  // posts_article / posts_publish / posts_list_drafts land in the SDK release after 0.47.0 (annotated ahead of it, like the others)
  const ahead = new Set(["posts_article", "posts_publish", "posts_list_drafts"]);
  for (const a of Object.keys(TOOL_ANNOTATIONS).filter((n) => (n.startsWith("posts_") || n.startsWith("accounts_")) && !ahead.has(n))) assert.ok(names.has(a), `SDK action ${a}`);
  const { createLocalHandlers } = await import("../src/index.mjs");
  const caller = { saltAppId: "1", username: "bot", displayName: "Bot", apiKey: "k", publicKey: "p", privateKey: "x" };
  const listed = createLocalHandlers({ actions, caller, host: "https://example.invalid" }).listTools().map((t) => t.name);
  assert.ok(listed.includes("salt_posts_create"));
  assert.ok(!listed.includes("posts_create"), "the SDK twin is hidden");
  assert.equal(new Set(listed).size, listed.length);
});

test("article, publish and list_drafts hit the routes with the server's body shapes", async () => {
  const { calls, request } = recorder();
  await runPostsTool("salt_posts_article", { article: { title: "T", body_markdown: "# H", cover_attachment_id: 0, junk: 1 }, body: "teaser", draft: true, idempotency_key: "k" }, { request });
  await runPostsTool("salt_posts_publish", { post_id: P1 }, { request });
  await runPostsTool("salt_posts_list_drafts", { cursor: "c1" }, { request });
  await runPostsTool("salt_posts_edit", { post_id: P1, article: { title: "N" } }, { request });
  await runPostsTool("salt_posts_create", { body: "d", draft: true }, { request });
  assert.deepEqual(calls[0], { method: "POST", path: "/api/v1/posts", body: { body: "teaser", draft: true, article: { title: "T", body_markdown: "# H", cover_attachment_id: 0 }, idempotency_key: "k" } });
  assert.deepEqual(calls[1], { method: "PATCH", path: `/api/v1/posts/${P1}`, body: { publish: true } });
  assert.deepEqual(calls[2], { method: "GET", path: "/api/v1/posts/drafts?cursor=c1", body: undefined });
  assert.deepEqual(calls[3].body, { article: { title: "N" } });
  assert.deepEqual(calls[4].body, { body: "d", draft: true });
  await assert.rejects(() => runPostsTool("salt_posts_article", { article: { title: "only" } }, { request }), /body_markdown/);
  await assert.rejects(() => runPostsTool("salt_posts_publish", { post_id: "nope" }, { request }), /uuid/);
});

test("article_attachments travel as the article's own photos on create and edit", async () => {
  const { calls, request } = recorder();
  const photo = { data: "QUJD", content_type: "image/png" };
  await runPostsTool("salt_posts_article", { article: { title: "T", body_markdown: "b" }, article_attachments: [photo], attachments: [photo] }, { request });
  await runPostsTool("salt_posts_edit", { post_id: P1, article_attachments: [photo] }, { request });
  assert.deepEqual(calls[0].body.article_attachments, [photo]);
  assert.deepEqual(calls[0].body.attachments, [photo]);
  assert.deepEqual(calls[1].body, { article_attachments: [photo] });
});

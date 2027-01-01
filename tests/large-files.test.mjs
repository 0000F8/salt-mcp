// Files above the inline limit, through the local server's file tools and `--as-me`, against tests/support/fake-salt-files.mjs.
// The other end of each round trip is salt-agent-sdk's own client. Needs a salt-agent-sdk with large files (sdk.ref).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, truncateSync, openSync, readSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sdk from "salt-agent-sdk";
import { createLocalHandlers } from "../src/index.mjs";
import { createMeHandlers, DATA_LABEL } from "../src/me-tools.mjs";
import { decryptAttachmentBytes } from "../src/me-crypto.mjs";
import { STREAMS, INLINE_MAX_BYTES, INLINE_MAX_CIPHERTEXT_BYTES, presentAttachment, sizeText } from "../src/files.mjs";
import { startFakeSalt, keypair, PART_BYTES } from "./support/fake-salt-files.mjs";

const BIG = INLINE_MAX_BYTES + 3 * 1024 * 1024 + 7;
const skip = STREAMS ? false : "the installed salt-agent-sdk has no large-file support (see sdk.ref)";

const work = mkdtempSync(join(tmpdir(), "salt-large-"));
process.env.SALT_MCP_FILES_DIR = join(work, "files");
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const file = (name, bytes) => {
  const path = join(work, name);
  writeFileSync(path, bytes);
  return path;
};

let keys;
let salt;
let tools;
let client;
let me;

before(async () => {
  if (skip) return;
  keys = await keypair();
  salt = await startFakeSalt({ members: [{ id: "a", public_key: keys.publicKey }] });
  const caller = { saltAppId: "1", username: "b", displayName: "B", apiKey: "k", publicKey: keys.publicKey, privateKey: keys.privateKey };
  client = sdk.createSaltClient({ host: salt.host });
  const identities = sdk.createIdentityStore();
  identities.register(caller);
  const actions = sdk.createActions({ client, identities, pgpPassphrase: "pw", publicWebhookUrl: "", walletMasterKey: "u" });
  tools = createLocalHandlers({ actions, caller, host: salt.host, pgpPassphrase: "pw" });
  // `--as-me` over the same server: the session is the owner's, its key the same one.
  const session = {
    me: { id: "a" },
    decrypt: (armored) => sdk.decrypt(armored, keys.privateKey, "pw"),
    get: async (path) => (await fetch(`${salt.host}${path}`)).json(),
    getBytes: async (path) => Buffer.from(await (await fetch(`${salt.host}${path}`)).arrayBuffer()),
    request: (method, path) => fetch(`${salt.host}${path}`, { method }),
    fetchStorage: (url, init) => fetch(url, init),
  };
  me = createMeHandlers({ session, readOnly: true, host: salt.host });
});

after(() => salt?.close());

const meta = async (messageId) => sdk.decryptAttachmentMeta(salt.state.messages.get(messageId).resource.encrypted_key, keys.privateKey, "pw");

test("salt_send_file streams a big file and the SDK reads it back byte for byte", { skip }, async () => {
  const path = file("video.mp4", randomBytes(BIG));
  const sent = await tools.callTool("salt_send_file", { chat_id: "7", path });
  assert.equal(sent.size, BIG);
  assert.equal(sent.sha256, sha(path));
  assert.equal(sent.content_type, "video/mp4");
  assert.ok(salt.state.puts.length > 1, "sent in parts");
  const out = join(work, "sdk-out");
  await client.downloadFile("k", sent.message_id, await meta(sent.message_id), out);
  assert.equal(sha(out), sha(path));
});

test("a file the SDK sends is read by salt_read_attachment and salt_me_read_attachment byte for byte", { skip }, async () => {
  const path = file("data.bin", randomBytes(BIG));
  const { message_id } = await client.sendFile("k", "7", { path, contentType: "application/octet-stream" });

  for (const [handlers, name] of [[tools, "salt_read_attachment"], [me, "salt_me_read_attachment"]]) {
    const read = await handlers.callTool(name, { message_id, save_dir: join(work, name) });
    assert.equal(read.size, BIG);
    assert.equal(read.sha256, sha(path));
    assert.equal(sha(read.path), sha(path));
    assert.equal(read.shown, false);
    assert.deepEqual(readdirSync(join(work, name)), [`${message_id}-data.bin`], "no part file is left");
  }
});

test("salt_send_file streams a big file from a URL", { skip }, async () => {
  const bytes = randomBytes(BIG);
  const host = createServer((req, res) => {
    const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range || "");
    const part = range ? bytes.subarray(Number(range[1]), Number(range[2]) + 1) : bytes;
    res.writeHead(range ? 206 : 200, { "content-length": part.length, "accept-ranges": "bytes" });
    res.end(req.method === "HEAD" ? undefined : part);
  });
  await new Promise((resolve) => host.listen(0, "127.0.0.1", resolve));
  try {
    const sent = await tools.callTool("salt_send_file", { chat_id: "7", url: `http://127.0.0.1:${host.address().port}/clip.mp4` });
    assert.equal(sent.filename, "clip.mp4");
    const read = await tools.callTool("salt_read_attachment", { message_id: sent.message_id });
    assert.equal(read.sha256, createHash("sha256").update(bytes).digest("hex"));
  } finally {
    host.closeAllConnections();
    host.close();
  }
});

test("a big text file is read by range", { skip }, async () => {
  const line = "héllo wörld, line by line\n";
  const text = line.repeat(Math.ceil(BIG / Buffer.byteLength(line)));
  const path = file("log.txt", text);
  const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path });

  const first = await tools.callTool("salt_read_attachment", { message_id, length: 1000 });
  assert.ok(first.text.startsWith(`${DATA_LABEL} ${line}`));
  assert.equal(first.truncated, true);
  assert.ok(first.next_offset <= 1000);
  const second = await tools.callTool("salt_read_attachment", { message_id, offset: first.next_offset, length: 1000 });
  assert.equal(second.offset, first.next_offset);
  const joined = first.text.slice(DATA_LABEL.length + 1) + second.text.slice(DATA_LABEL.length + 1);
  assert.ok(text.startsWith(joined) && !joined.includes("�"), "no character is cut in half");
  const mine = await me.callTool("salt_me_read_attachment", { message_id, offset: Buffer.byteLength(text) - 10 });
  assert.equal(mine.next_offset, null);
  assert.equal(mine.truncated, false);
});

test("a connection dropped mid-upload is retried, and only the dropped part is sent again", { skip }, async () => {
  const path = file("dropped.bin", randomBytes(BIG));
  salt.state.puts.length = 0;
  salt.state.dropped.length = 0;
  Object.assign(salt.state, { drop: 2, dropPart: 3 });
  const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path });
  assert.deepEqual(salt.state.dropped, [3, 3]);
  assert.equal(new Set(salt.state.puts).size, salt.state.puts.length, "no stored part was sent twice");
  const read = await tools.callTool("salt_read_attachment", { message_id });
  assert.equal(read.sha256, sha(path));
});

test("a send that gave up resumes on the next call and sends only the missing parts", { skip }, async () => {
  const path = file("resume.bin", randomBytes(BIG));
  Object.assign(salt.state, { drop: 6, dropPart: 2 });
  salt.state.puts.length = 0;
  const uploadsBefore = salt.state.uploads.size;
  await assert.rejects(tools.callTool("salt_send_file", { chat_id: "7", path }), /fetch failed/);
  const first = [...salt.state.puts];
  assert.ok(first.length > 0 && !first.includes(2));

  salt.state.puts.length = 0;
  const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path });
  assert.equal(salt.state.uploads.size, uploadsBefore + 1, "the same upload");
  assert.deepEqual(salt.state.puts.filter((n) => first.includes(n)), [], "stored parts are not sent again");
  assert.equal(first.length + salt.state.puts.length, Math.ceil(sdk.streamCiphertextLength(BIG, sdk.STREAM_CHUNK_BYTES) / PART_BYTES));
  assert.equal((await tools.callTool("salt_read_attachment", { message_id })).sha256, sha(path));
});

for (const [name, damage] of [
  ["a changed byte", (path) => {
    const fd = openSync(path, "r+");
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, 20 * 1024 * 1024);
    writeSync(fd, Buffer.from([b[0] ^ 1]), 0, 1, 20 * 1024 * 1024);
    closeSync(fd);
  }],
  ["a cut-off file", (path) => truncateSync(path, 5 * (sdk.STREAM_CHUNK_BYTES + 16))],
]) {
  test(`both read tools refuse ${name} and leave nothing behind`, { skip }, async () => {
    const path = file("tamper.bin", randomBytes(BIG));
    const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path });
    damage(salt.state.messages.get(message_id).object);
    for (const [handlers, tool] of [[tools, "salt_read_attachment"], [me, "salt_me_read_attachment"]]) {
      const dir = join(work, `${tool}-${name}`);
      await assert.rejects(handlers.callTool(tool, { message_id, save_dir: dir }), (err) => err instanceof sdk.FileIntegrityError);
      assert.deepEqual(readdirSync(dir), []);
    }
  });
}

test("salt_replace_folder_file replaces a file in place, big and small, keeping its name", { skip }, async () => {
  const original = file("plan.bin", randomBytes(100));
  const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path: original });

  const big = file("new-contents.tmp", randomBytes(BIG));
  const replaced = await tools.callTool("salt_replace_folder_file", { folder_id: "7", message_id, path: big });
  assert.equal(replaced.version, 2);
  assert.equal(replaced.filename, "plan.bin");
  assert.equal((await tools.callTool("salt_read_attachment", { message_id })).sha256, sha(big));

  const small = file("small.tmp", randomBytes(200));
  await tools.callTool("salt_replace_folder_file", { folder_id: "7", message_id, path: small });
  assert.equal((await tools.callTool("salt_read_attachment", { message_id, save_dir: join(work, "small") })).sha256, sha(small));
});

test("a small text file is answered from memory; salt_me's decryption of inline files is unchanged", { skip }, async () => {
  const path = file("note.txt", "hello\n");
  const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path });
  const note = await me.callTool("salt_me_read_attachment", { message_id });
  assert.equal(note.text, `${DATA_LABEL} hello\n`);
  assert.equal(note.path, undefined, "nothing was written to disk");
  const m = await meta(message_id);
  assert.equal((await decryptAttachmentBytes(readFileSync(salt.state.messages.get(message_id).object), m.key, m.iv)).toString(), "hello\n");
});

test("a phone-linked computer is told what to do about a big file", { skip }, async () => {
  const path = file("linked.bin", randomBytes(BIG));
  const { message_id } = await tools.callTool("salt_send_file", { chat_id: "7", path });
  salt.state.linkedComputer = true;
  await assert.rejects(me.callTool("salt_me_read_attachment", { message_id }), /phone-linked.*--password.*saltapp\.ai/s);
  salt.state.linkedComputer = false;
});

test("the tools say the sizes the SDK carries", { skip }, () => {
  const inline = sizeText(INLINE_MAX_BYTES);
  for (const [handlers, name] of [[tools, "salt_read_attachment"], [tools, "salt_send_file"], [tools, "salt_replace_folder_file"], [me, "salt_me_read_attachment"]]) {
    const { description } = handlers.listTools().find((t) => t.name === name);
    assert.ok(description.includes(inline) && description.includes(sizeText(sdk.MAX_STREAM_BYTES)), `${name}: ${description}`);
  }
});

test("an unstreamed attachment that is over the inline limit is refused, claimed or actual", async () => {
  const open = (meta, inlineBytes) => presentAttachment({ messageId: "m-over", meta, info: {}, inlineBytes, saveDir: join(work, "over") });
  let fetched = false;
  await assert.rejects(open({ filename: "x.bin", size: INLINE_MAX_BYTES + 1 }, async () => ((fetched = true), Buffer.alloc(1))), /not streamed but claims/);
  assert.equal(fetched, false, "refused before anything is downloaded");
  await assert.rejects(open({ filename: "x.bin", size: 1 }, async () => Buffer.alloc(INLINE_MAX_CIPHERTEXT_BYTES + 1)), /inline attachment is .*cannot be opened safely/);
});

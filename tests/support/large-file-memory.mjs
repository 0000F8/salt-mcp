// Peak memory and time of the file tools on a large file (default 1024 MB):
//   node tests/support/large-file-memory.mjs [megabytes]
// Each tool runs in its own process, so its peak RSS is its own; the fake Salt and storage stay in this one. Needs about
// four times the file's size on disk, all under the temp dir and removed at the end.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sdk from "salt-agent-sdk";
import { createLocalHandlers } from "../../src/index.mjs";
import { createMeHandlers } from "../../src/me-tools.mjs";
import { startFakeSalt, keypair } from "./fake-salt-files.mjs";

const hashOf = async (path) => {
  const hash = createHash("sha256");
  for await (const piece of createReadStream(path)) hash.update(piece);
  return hash.digest("hex");
};

async function child(op, host, keysPath, arg) {
  const keys = JSON.parse(await readFile(keysPath, "utf8"));
  const caller = { saltAppId: "1", username: "b", displayName: "B", apiKey: "k", publicKey: keys.publicKey, privateKey: keys.privateKey };
  const actions = { definitions: [] };
  const tools = createLocalHandlers({ actions, caller, host, pgpPassphrase: "pw" });
  const started = Date.now();
  let out = {};
  if (op === "send") out = await tools.callTool("salt_send_file", { chat_id: "7", path: arg });
  if (op === "read") out = await tools.callTool("salt_read_attachment", { message_id: arg });
  if (op === "me-read") {
    const session = {
      me: { id: "a" },
      decrypt: (armored) => sdk.decrypt(armored, keys.privateKey, "pw"),
      get: async (path) => (await fetch(`${host}${path}`)).json(),
      request: (method, path) => fetch(`${host}${path}`, { method }),
      fetchStorage: (url, init) => fetch(url, init),
    };
    out = await createMeHandlers({ session, readOnly: true, host }).callTool("salt_me_read_attachment", { message_id: arg });
  }
  // maxRSS is in kilobytes.
  console.log(JSON.stringify({ op, seconds: (Date.now() - started) / 1000, peak_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024), message_id: out.message_id, sha256: out.sha256, path: out.path }));
}

async function main(megabytes) {
  const work = await mkdtemp(join(tmpdir(), "salt-memory-"));
  const keys = await keypair();
  const salt = await startFakeSalt({ members: [{ id: "a", public_key: keys.publicKey }], partBytes: 16 * 1024 * 1024 });
  try {
    const keysPath = join(work, "keys.json");
    await writeFile(keysPath, JSON.stringify(keys), { mode: 0o600 });
    const source = join(work, "source.bin");
    const handle = await open(source, "w");
    for (let i = 0; i < megabytes; i++) await handle.write(randomBytes(1024 * 1024));
    await handle.close();
    const expected = await hashOf(source);

    const run = async (op, arg = "", dir = "files") => {
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), "child", op, salt.host, keysPath, arg], {
        env: { ...process.env, SALT_MCP_FILES_DIR: join(work, dir) },
      });
      return JSON.parse(stdout.trim().split("\n").at(-1));
    };
    console.log(JSON.stringify({ file_mb: megabytes }));
    console.log(JSON.stringify(await run("nothing")));
    const sent = await run("send", source);
    console.log(JSON.stringify(sent));
    for (const op of ["read", "me-read"]) {
      const read = await run(op, sent.message_id, op);
      if (read.sha256 !== expected || (await hashOf(read.path)) !== expected) throw new Error(`${op}: the file read back differs`);
      console.log(JSON.stringify(read));
      await rm(join(work, op), { recursive: true, force: true });
    }
    console.log("MEMORY_OK byte-identical");
  } finally {
    await salt.close();
    await rm(work, { recursive: true, force: true });
  }
}

const [first, ...rest] = process.argv.slice(2);
if (first === "child") await child(...rest);
else await main(Number(first) || 1024);

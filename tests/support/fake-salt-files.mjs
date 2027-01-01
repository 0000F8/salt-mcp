// A stand-in for the parts of salt-api a file travels through, and the object storage behind its presigned URLs, over
// real HTTP so a connection can actually be dropped. Parts and objects are kept on disk, so a 1 GB file costs the
// server no memory (tests/support/large-file-memory.mjs measures the other side).

import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import openpgp from "openpgp";

export const PART_BYTES = 3 * 1024 * 1024 + 123; // not a multiple of the 4 MiB chunk, so chunks straddle parts

export const keypair = () => openpgp.generateKey({ type: "ecc", curve: "curve25519", userIDs: [{ name: "x" }], passphrase: "pw", format: "armored" });

const body = async (req) => {
  const pieces = [];
  for await (const piece of req) pieces.push(piece);
  return Buffer.concat(pieces);
};

/** `members` is [{id, public_key}]: everyone in every chat of this server. */
export async function startFakeSalt({ members, partBytes = PART_BYTES } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "salt-fake-"));
  const uploads = new Map();
  const messages = new Map();
  const state = { drop: 0, dropPart: 0, puts: [], dropped: [], requests: [], members, uploads, messages, linkedComputer: false };
  let nextMessage = 100;
  let host;

  const json = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const payload = (u) => ({ id: u.id, state: u.state, byte_size: u.size, part_size: partBytes, part_count: Math.ceil(u.size / partBytes) });
  const newObject = async (bytes) => {
    const path = join(dir, `object-${messages.size}-${Math.random().toString(36).slice(2)}`);
    await writeFile(path, bytes);
    return path;
  };
  const objectFrom = async (b) => (b.attachment_upload_id ? uploads.get(b.attachment_upload_id).object : newObject(Buffer.from(b.attachment, "base64")));
  const resourceFor = async (object, key) => ({ id: `att-${nextMessage}`, byte_size: (await stat(object)).size, encrypted_key: key, encrypted_key_sender: null });

  async function storage(req, res, url) {
    if (req.headers["api-key"] || req.headers.authorization) return json(res, 400, { error: "a credential reached storage" });
    if (req.method === "PUT") {
      const number = Number(url.searchParams.get("n"));
      const upload = uploads.get(url.searchParams.get("upload"));
      if (state.drop > 0 && (!state.dropPart || state.dropPart === number)) {
        state.drop--;
        state.dropped.push(number);
        req.once("data", () => req.socket.destroy()); // the connection dies part-way through the part
        return;
      }
      const path = join(dir, `${upload.id}-${number}`);
      const handle = await open(path, "w");
      let size = 0;
      for await (const piece of req) {
        await handle.write(piece);
        size += piece.length;
      }
      await handle.close();
      state.puts.push(number);
      upload.parts.set(number, { path, size });
      return json(res, 200, {});
    }
    const object = messages.get(url.searchParams.get("message")).object;
    const total = (await stat(object)).size;
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range || "")?.[1] ?? 0);
    if (from >= total) return json(res, 416, {});
    res.writeHead(206, { "content-range": `bytes ${from}-${total - 1}/${total}`, "content-length": total - from });
    createReadStream(object, { start: from }).pipe(res);
  }

  async function api(req, res, url) {
    const raw = await body(req);
    const b = raw.length ? JSON.parse(raw) : {};
    const path = url.pathname;
    state.requests.push(`${req.method} ${path}`);
    let m;
    if ((m = /^\/api\/v1\/chats\/([^/]+)$/.exec(path))) return json(res, 200, { session: { id: m[1], users: state.members }, messages: [] });
    if (path === "/api/v1/uploads" && req.method === "POST") {
      const id = `up-${uploads.size + 1}`;
      uploads.set(id, { id, state: "uploading", size: b.byte_size, parts: new Map() });
      return json(res, 201, payload(uploads.get(id)));
    }
    if ((m = /^\/api\/v1\/uploads\/([^/]+)(\/parts|\/complete)?$/.exec(path))) {
      const upload = uploads.get(m[1]);
      if (!upload) return json(res, 404, { error: "Not found" });
      if (m[2] === "/parts") return json(res, 200, { parts: b.numbers.map((n) => ({ number: n, url: `${host}/storage?upload=${upload.id}&n=${n}` })) });
      if (m[2] === "/complete") {
        upload.object = join(dir, `${upload.id}.object`);
        const out = await open(upload.object, "w");
        for (let n = 1; n <= payload(upload).part_count; n++) {
          for await (const piece of createReadStream(upload.parts.get(n).path)) await out.write(piece);
          await rm(upload.parts.get(n).path);
        }
        await out.close();
        if ((await stat(upload.object)).size !== upload.size) return json(res, 422, { error: "size mismatch" });
        upload.state = "complete";
        return json(res, 200, payload(upload));
      }
      if (req.method === "DELETE") {
        uploads.delete(upload.id);
        return json(res, 200, {});
      }
      return json(res, 200, { ...payload(upload), uploaded_parts: [...upload.parts].map(([number, p]) => ({ number, size: p.size })) });
    }
    if (path === "/api/v1/messages" && req.method === "POST") {
      const id = String(++nextMessage);
      const object = await objectFrom(b);
      messages.set(id, { id, chat_id: b.chat_id, object, resource: await resourceFor(object, b.attachment_encrypted_key), inline: !b.attachment_upload_id });
      return json(res, 200, { message_id: id });
    }
    if ((m = /^\/api\/v1\/folders\/([^/]+)\/files\/([^/]+)$/.exec(path)) && req.method === "PUT") {
      const message = messages.get(m[2]);
      message.object = await objectFrom(b);
      message.version = (message.version ?? 1) + 1;
      message.resource = await resourceFor(message.object, b.encrypted_key);
      return json(res, 200, { resource: { ...message.resource, version: message.version } });
    }
    if ((m = /^\/api\/v1\/messages\/([^/]+)(\/attachment|\/attachment_url)?$/.exec(path))) {
      const message = messages.get(m[1]);
      if (!message) return json(res, 404, { error: "Not found" });
      if (m[2] === "/attachment_url") {
        if (state.linkedComputer) return json(res, 403, { error: "This computer can't do that.", code: "linked_device_restricted" });
        return json(res, 200, { url: `${host}/storage?message=${message.id}`, byte_size: (await stat(message.object)).size, expires_in: 3600 });
      }
      if (m[2]) {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return res.end(await readFile(message.object));
      }
      return json(res, 200, { id: message.id, chat_id: message.chat_id, resource_type: "Attachment", resource: message.resource });
    }
    return json(res, 404, { error: "Not found" });
  }

  await mkdir(dir, { recursive: true });
  const server = createServer((req, res) => {
    const url = new URL(req.url, host);
    (url.pathname === "/storage" ? storage : api)(req, res, url).catch((err) => json(res, 500, { error: String(err) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  host = `http://127.0.0.1:${server.address().port}`;
  return {
    host,
    dir,
    state,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

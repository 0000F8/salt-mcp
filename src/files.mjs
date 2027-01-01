// Attachment files of any size, shared by the local server's file tools and `--as-me`.
//
// A file above the inline limit is salt-stream-v1 (salt-agent-sdk largeFile.ts): it is decrypted to disk a verified
// chunk at a time, never held in memory, and a partial download resumes. A small text or image is answered from memory;
// everything else is saved under SALT_MCP_FILES_DIR (default ~/.salt-mcp/files) and the tool says where, with its sha256.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import sdk from "salt-agent-sdk";
import { McpImageResult } from "./tool-result.mjs";

export const INLINE_MAX_BYTES = sdk.MAX_ATTACHMENT_BYTES;
export const INLINE_MAX_CIPHERTEXT_BYTES = INLINE_MAX_BYTES + 16; // one inline ciphertext: plaintext + GCM tag
/** False with a salt-agent-sdk from before large files: only files up to INLINE_MAX_BYTES work then. */
export const STREAMS = typeof sdk.downloadDecrypted === "function";

export const TEXT_MAX_BYTES = 1024 * 1024; // one text answer; the rest is read by range
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const TEXT_TYPES = new Set([
  "application/json", "application/xml", "application/javascript", "application/x-javascript", "application/x-yaml",
  "application/yaml", "application/toml", "application/x-sh", "application/sql", "application/csv", "application/markdown",
]);
const TEXT_EXTENSIONS = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|xml|html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|sh|sql|log|ini|env|conf|svg)$/i;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function sizeText(bytes) {
  const units = [["TB", 1024 ** 4], ["GB", 1024 ** 3], ["MB", 1024 ** 2], ["KB", 1024]];
  const [unit, by] = units.find(([, n]) => bytes >= n) ?? ["bytes", 1];
  return `${Math.round((bytes / by) * 10) / 10} ${unit}`;
}

/** What the read tools say they carry, from the SDK's own constants. */
export const READ_SIZE_NOTE = STREAMS
  ? `Any size up to ${sizeText(sdk.MAX_STREAM_BYTES)}: above ${sizeText(INLINE_MAX_BYTES)} the file is streamed to disk and only verified chunks are kept.`
  : `This install reads files up to ${sizeText(INLINE_MAX_BYTES)}; larger ones need a newer salt-agent-sdk.`;

export const filesDir = (env = process.env) => resolve(env.SALT_MCP_FILES_DIR || join(homedir(), ".salt-mcp", "files"));

/** A safe file name short enough to carry the download's `.salt-part` suffix and a message id. */
function safeName(name) {
  let safe = sdk.sanitizeAttachmentFilename(name);
  const dot = safe.lastIndexOf(".");
  const ext = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : "";
  let stem = ext ? safe.slice(0, dot) : safe;
  while (Buffer.byteLength(stem + ext) > 150) stem = stem.slice(0, -1);
  return stem + ext;
}

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const piece of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(piece);
  return hash.digest("hex");
}

const isTextType = (type, filename) =>
  !IMAGE_TYPES.has(type) && (type.startsWith("text/") || TEXT_TYPES.has(type) || type.endsWith("+json") || type.endsWith("+xml") || TEXT_EXTENSIONS.test(filename || ""));

/** Bytes [offset, offset+length) as UTF-8, moved inwards so no character is cut in half. */
async function textRange(read, size, offset, length) {
  const want = Math.min(length, TEXT_MAX_BYTES, Math.max(0, size - offset));
  const buf = await read(offset, want);
  let from = 0;
  if (offset > 0) while (from < buf.length && (buf[from] & 0xc0) === 0x80) from++;
  let to = buf.length;
  if (offset + buf.length < size) {
    let lead = to - 1;
    while (lead >= from && (buf[lead] & 0xc0) === 0x80) lead--;
    const need = lead < from ? 1 : buf[lead] >= 0xf0 ? 4 : buf[lead] >= 0xe0 ? 3 : buf[lead] >= 0xc0 ? 2 : 1;
    if (lead > from && lead + need > to) to = lead;
  }
  const next = offset + to < size ? offset + to : null;
  return { text: buf.subarray(from, to).toString("utf8"), offset: offset + from, next_offset: next, truncated: next !== null };
}

const fileReader = (path) => async (position, length) => {
  const handle = await open(path, "r");
  try {
    const out = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(out, got, length - got, position + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    return out.subarray(0, got);
  } finally {
    await handle.close();
  }
};

const saved = new Map(); // destination -> {key, size, mtimeMs, sha256}: a ranged read does not download again
const inFlight = new Map(); // destination -> promise: two reads of one file share one download

async function saveStreamed(dest, key, download) {
  const known = saved.get(dest);
  const now = await stat(dest).catch(() => null);
  if (known && now && known.key === key && known.size === now.size && known.mtimeMs === now.mtimeMs) return known;
  await download(dest);
  const done = await stat(dest);
  const entry = { key, size: done.size, mtimeMs: done.mtimeMs, sha256: await sha256File(dest) };
  saved.set(dest, entry);
  return entry;
}

/**
 * Opens one attachment.
 *   info         the public description {filename, content_type, size, ...}
 *   meta         the decrypted attachment key envelope
 *   inlineBytes  () => the plaintext of an inline (single-shot) attachment
 *   download     (destPath) => writes a salt-stream-v1 file there, verified chunks only
 *   wrap         labels message-derived text as data
 */
export async function presentAttachment({ messageId, meta, info, inlineBytes, download, offset, length, saveDir, wrap = (t) => t }) {
  const from = offset ?? 0;
  const count = length ?? TEXT_MAX_BYTES;
  if (!Number.isSafeInteger(from) || from < 0) throw new Error("offset must be a whole number of bytes, 0 or more.");
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("length must be a whole number of bytes, 1 or more.");

  const type = String(meta.content_type || "").split(";")[0].trim().toLowerCase();
  const dir = saveDir ? resolve(String(saveDir)) : join(filesDir(), String(messageId));
  const dest = join(dir, saveDir ? `${messageId}-${safeName(meta.filename)}` : safeName(meta.filename));

  if (meta.v === undefined && meta.size > INLINE_MAX_BYTES) {
    throw new Error(`This attachment is not streamed but claims ${sizeText(meta.size)}; it cannot be opened safely.`);
  }

  let bytes; // set for an inline file
  let size;
  let sha256;
  if (meta.v !== undefined) {
    if (!STREAMS) throw new Error(`This file is larger than ${sizeText(INLINE_MAX_BYTES)} and this install's salt-agent-sdk can't stream it. Update salt-mcp.`);
    if (meta.v !== sdk.STREAM_FORMAT) throw new Error(`Unknown attachment format "${String(meta.v).slice(0, 40)}". Update salt-mcp.`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!inFlight.has(dest)) inFlight.set(dest, saveStreamed(dest, meta.key, download).finally(() => inFlight.delete(dest)));
    ({ size, sha256 } = await inFlight.get(dest));
  } else {
    bytes = await inlineBytes();
    if (bytes.length > INLINE_MAX_CIPHERTEXT_BYTES) {
      throw new Error(`This inline attachment is ${sizeText(bytes.length)}; it cannot be opened safely.`);
    }
    size = bytes.length;
    sha256 = createHash("sha256").update(bytes).digest("hex");
  }

  const read = bytes ? async (position, n) => bytes.subarray(position, position + n) : fileReader(dest);
  const looksText = isTextType(type, meta.filename) && !(await read(0, Math.min(8192, size))).includes(0);
  const image = IMAGE_TYPES.has(type) && size <= IMAGE_MAX_BYTES;
  const range = looksText ? await textRange(read, size, from, count) : null;

  // A small text or picture that is shown whole never touches the disk.
  let path = bytes ? undefined : dest;
  if (bytes && (saveDir || !(image || (range && !range.truncated && from === 0)))) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${dest}.tmp-${process.pid}`;
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, dest);
    path = dest;
  }

  const base = { ...info, size, sha256, ...(path ? { path } : {}) };
  if (range) return { ...base, shown: true, ...range, text: wrap(range.text) };
  if (image) {
    return new McpImageResult([
      { type: "text", text: JSON.stringify({ ...base, shown: true }, null, 2) },
      { type: "image", data: (bytes ?? (await read(0, size))).toString("base64"), mimeType: type },
    ]);
  }
  return { ...base, shown: false, note: `Not shown here. The decrypted file is saved at path.` };
}

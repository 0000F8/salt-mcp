// Test preload: every temp dir a test makes under the OS temp dir with a
// salt-* (or saltme-) prefix is removed when the test file's process ends.
// node --test runs each file in its own process, so this runs once per file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

const made = new Set();
const real = fs.mkdtempSync;
const root = fs.realpathSync(os.tmpdir());

fs.mkdtempSync = function (prefix, ...rest) {
  const dir = real.call(fs, prefix, ...rest);
  try {
    const abs = path.resolve(String(dir));
    const rel = path.relative(root, fs.realpathSync(abs));
    if (!rel.startsWith("..") && /^(salt|saltme-|reg-)/.test(path.basename(abs))) made.add(abs);
  } catch {}
  return dir;
};
// Files that `import { mkdtempSync } from "node:fs"` see the patched function too.
syncBuiltinESMExports();

process.on("exit", () => {
  for (const dir of made) {
    try { fs.chmodSync(dir, 0o700); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

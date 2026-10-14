/**
 * Content-addressed tree snapshot, run INSIDE a container so it can read the
 * mode-700 directories and root-owned files a real boot creates.
 *
 * Usage:  node snapshot.mjs <root> [<root> ...]      -> JSON on stdout
 *
 * One row per entry: "dir", "link:<target>" (never followed), or
 * "sha256:<hex>". Byte-level no-op means two snapshots compare equal, which is
 * the same instrument the shipped unit spec uses
 * (runtime/src/gateway/player-one-rename-171-jump.test.ts `snapshotTree`).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function walk(root, rows, dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    rows[`${path.relative(root, dir)}`] = `unreadable:${String(error?.code ?? error)}`;
    return;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full);
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      rows[rel] = `unreadable:${String(error?.code ?? error)}`;
      continue;
    }
    if (stat.isSymbolicLink()) {
      rows[rel] = `link:${fs.readlinkSync(full)}`;
    } else if (stat.isDirectory()) {
      rows[rel] = "dir";
      walk(root, rows, full);
    } else if (stat.isFile()) {
      try {
        rows[rel] = `sha256:${crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`;
      } catch (error) {
        rows[rel] = `unreadable:${String(error?.code ?? error)}`;
      }
    } else {
      rows[rel] = "special";
    }
  }
}

const out = {};
for (const root of process.argv.slice(2)) {
  const rows = {};
  if (fs.existsSync(root)) walk(root, rows, root);
  else rows["<missing>"] = "absent";
  out[root] = rows;
}
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);

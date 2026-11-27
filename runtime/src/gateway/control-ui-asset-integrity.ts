/**
 * Subresource integrity for the dashboard's own built files, when they are served from a UI asset origin
 * (control-ui-asset-origin.ts). The digest is of the file in this gateway's bundle, so a file the origin swapped
 * fails in the browser and fails the origin's check (control-ui-asset-origin-check.ts) before any page points there.
 *
 * Only content-hashed files under `assets/` are read: their names never change content, so one digest per file per
 * build is enough, cached by path, size and modification time.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isContentHashedAsset } from "./control-ui-static.js";

const CACHE_LIMIT = 512;
const cache = new Map<string, string>();

/** The `integrity` value of bytes: `sha256-<base64>`, as browsers compare it. */
export function integrityOf(bytes: Uint8Array): string {
  return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

/** The `integrity` value of `/assets/<name>-<hash>.<ext>` in the bundle at `root`, or null when it is not one. */
export function assetIntegrity(root: string, assetPath: string): string | null {
  const rel = assetPath.replace(/^\//u, "");
  if (!isContentHashedAsset(rel)) {
    return null;
  }
  const file = path.join(root, rel);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  const key = `${file}\0${stat.size}\0${stat.mtimeMs}`;
  const known = cache.get(key);
  if (known) {
    return known;
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (cache.size >= CACHE_LIMIT) {
    cache.clear();
  }
  const value = integrityOf(bytes);
  cache.set(key, value);
  return value;
}

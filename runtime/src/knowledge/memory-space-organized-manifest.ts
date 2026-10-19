/**
 * A zone's `.organized.json` manifest: the paths an organize-once pass has
 * already filed, for the pending-work check (`memory-space-zone-pending.ts`).
 *
 * The manifest is written by the Space's own agent and parsed on the gateway's
 * event loop during the minute scan, so what one parse may cost is bounded
 * before `JSON.parse` sees it. A review probe with a manifest just under the
 * old 16 MiB limit held the event loop for 2,914 ms nested `[[[...]]]` (then a
 * RangeError from the recursive walk of the result), 1,949 ms as unique short
 * strings, 1,198 ms as empty arrays, 589 ms as tiny objects (#13). Now the
 * file is read under the Space readers' limit (`MEMORY_SPACE_READ_MAX_BYTES`,
 * 1 MiB) and refused, before it is parsed, when it holds more than
 * `ORGANIZED_MANIFEST_MAX_VALUES` values; its strings are then collected
 * without recursion. Measured through the pending-work check on the dev box,
 * the longest stretch at that many values was 19 ms (one object of unique
 * numeric keys, or of unique short keys), 10 ms for 25,000 paths, and a
 * refused manifest costs a few milliseconds. A manifest kept the way the
 * Engram prompt says (one path string per filed file) holds 25,000 files at
 * most; the agent rewrites the whole file in one tool call each run, so one of
 * that size is already more than it can write.
 */

import { join } from "node:path";
import { readSafeExistingFileAsync } from "./memory-space-safe-read.js";
import type { ZoneTarget } from "./memory-space-zone-walk.js";

/** The most values a manifest may hold, counted as its commas and its opened arrays and objects. */
export const ORGANIZED_MANIFEST_MAX_VALUES = 25_000;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN_ARRAY = 0x5b;
const OPEN_OBJECT = 0x7b;

/**
 * Whether `raw` holds at most `limit` values. Outside strings, every value but
 * the first of each array or object follows a comma, and every array and
 * object opens with a bracket, so their count bounds what `JSON.parse` builds
 * (an object's keys included) whatever the shape. One pass over the text,
 * stopping at the first count past the limit.
 */
function withinValueLimit(raw: string, limit: number): boolean {
  let count = 0;
  let inString = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw.charCodeAt(index);
    if (inString) {
      if (char === BACKSLASH) {
        index += 1;
      } else if (char === QUOTE) {
        inString = false;
      }
      continue;
    }
    if (char === QUOTE) {
      inString = true;
    } else if (char === COMMA || char === OPEN_ARRAY || char === OPEN_OBJECT) {
      count += 1;
      if (count > limit) {
        return false;
      }
    }
  }
  return true;
}

/** Every string value anywhere in a parsed JSON value, an explicit stack in place of recursion. */
function collectStrings(root: unknown): Set<string> {
  const strings = new Set<string>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      strings.add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        pending.push(item);
      }
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) {
        pending.push(item);
      }
    }
  }
  return strings;
}

/** Read the set of already-handled paths from a zone's `.organized.json`
 *  manifest. Tolerant of shape: the engram agent isn't schema-pinned, so it
 *  may write `["user/x.md", ...]` or `[{ original, filed, ... }, ...]`. We
 *  treat any path string mentioned anywhere in the file as "handled", so a
 *  file's current (filed) path matching marks it settled. A missing manifest
 *  is empty; an existing invalid or unsafe manifest fails preflight, and one
 *  past either limit is unreadable with an EFBIG cause, which the provider
 *  classifies as a transient fault of that Space
 *  (`memory-space-unreadable-fault.ts`). */
export async function readOrganizedManifest(systemRoot: string, target: ZoneTarget): Promise<Set<string>> {
  const unreadableCode = `engram_pending_manifest_unreadable:${target.zone}`;
  const raw = await readSafeExistingFileAsync(
    systemRoot,
    join(target.lexicalRoot, ".organized.json"),
    `engram_pending_manifest_unsafe:${target.zone}`,
    unreadableCode,
  );
  if (raw === null) {
    return new Set();
  }
  if (!withinValueLimit(raw, ORGANIZED_MANIFEST_MAX_VALUES)) {
    const cause = Object.assign(new Error(`more than ${ORGANIZED_MANIFEST_MAX_VALUES} values`), { code: "EFBIG" });
    throw new Error(unreadableCode, { cause });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`engram_pending_manifest_invalid:${target.zone}`, { cause: error });
    }
    throw new Error(unreadableCode, { cause: error });
  }
  return collectStrings(parsed);
}

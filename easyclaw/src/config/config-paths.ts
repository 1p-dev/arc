import { isPlainObject } from "../utils.js";
import { isBlockedObjectKey } from "./prototype-keys.js";

type PathNode = Record<string, unknown>;

export function parseConfigPath(raw: string): {
  ok: boolean;
  path?: string[];
  error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Invalid path. Use dot notation (e.g. foo.bar).",
    };
  }
  const parts = trimmed.split(".").map((part) => part.trim());
  if (parts.some((part) => !part)) {
    return {
      ok: false,
      error: "Invalid path. Use dot notation (e.g. foo.bar).",
    };
  }
  if (parts.some((part) => isBlockedObjectKey(part))) {
    return { ok: false, error: "Invalid path segment." };
  }
  return { ok: true, path: parts };
}

export function setConfigValueAtPath(root: PathNode, path: string[], value: unknown): void {
  let cursor: PathNode = root;
  for (let idx = 0; idx < path.length - 1; idx += 1) {
    const key = path[idx];
    const next = cursor[key];
    if (!isPlainObject(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as PathNode;
  }
  cursor[path[path.length - 1]] = value;
}

function isIndexSegment(raw: string): boolean {
  return /^[0-9]+$/.test(raw);
}

/** The element a numeric segment addresses, or -1 when it addresses nothing. */
function arrayIndexFor(container: unknown[], segment: string): number {
  if (!isIndexSegment(segment)) {
    return -1;
  }
  const index = Number.parseInt(segment, 10);
  return Number.isFinite(index) && index >= 0 && index < container.length ? index : -1;
}

/**
 * Remove one value and any parent OBJECT the removal emptied.
 *
 * The pruning is the point: without it an undo leaves `a: {}` where the config
 * had no `a` at all, so a set/unset pair cannot claim to have restored what it
 * found (#555). Emptied ARRAYS are left in place — splicing the last element
 * out of a list is not the same statement as never having had the list.
 *
 * Numeric segments address array elements, which the CLI's now-deleted private
 * copy of this rule was the only implementation to support. It is here so
 * there is one copy: the CLI, the chat `/config unset` directive and runtime
 * overrides all resolve through this function.
 */
export function unsetConfigValueAtPath(root: PathNode, path: string[]): boolean {
  const stack: Array<{ node: PathNode | unknown[]; key: string }> = [];
  let cursor: PathNode | unknown[] = root;
  for (let idx = 0; idx < path.length - 1; idx += 1) {
    const key = path[idx];
    const next = Array.isArray(cursor)
      ? (() => {
          const index = arrayIndexFor(cursor, key);
          return index === -1 ? undefined : cursor[index];
        })()
      : cursor[key];
    if (!isPlainObject(next) && !Array.isArray(next)) {
      return false;
    }
    stack.push({ node: cursor, key });
    cursor = next as PathNode | unknown[];
  }
  const leafKey = path[path.length - 1];
  if (Array.isArray(cursor)) {
    const index = arrayIndexFor(cursor, leafKey);
    if (index === -1) {
      return false;
    }
    cursor.splice(index, 1);
  } else {
    if (!(leafKey in cursor)) {
      return false;
    }
    delete cursor[leafKey];
  }
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const { node, key } = stack[idx];
    // Only an object key can be pruned away: deleting an array element by key
    // would leave a hole rather than shorten the list.
    if (Array.isArray(node)) {
      break;
    }
    const child = node[key];
    if (isPlainObject(child) && Object.keys(child).length === 0) {
      delete node[key];
    } else {
      break;
    }
  }
  return true;
}

export function getConfigValueAtPath(root: PathNode, path: string[]): unknown {
  let cursor: unknown = root;
  for (const key of path) {
    if (!isPlainObject(cursor)) {
      return undefined;
    }
    cursor = cursor[key];
  }
  return cursor;
}

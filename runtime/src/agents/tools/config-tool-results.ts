/**
 * What an agent's tool result carries of a config read or write. Never the whole config: on an instance with many
 * agents it is far larger than anything a turn needs (a `config.patch` result once put ~115k tokens of every agent's
 * tool list into the calling chat, Frank, 25 Nov 2026).
 *
 * - A write (`config.patch`, `config.apply`) answers with what changed, the keys with their values before and after
 *   as the gateway redacted them (`gateway/server-methods/config-write-changes.ts`), the file's new hash for the next
 *   write, and whether a restart is scheduled.
 * - A read (`config.get`) answers with the value whole while it is small, and otherwise with an outline: its keys,
 *   their sizes and, for a list of entries with ids, the ids, so the caller can ask again with a narrower path.
 */

import { isPlainObject } from "../../infra/plain-object.js";

/** The largest value a read returns whole, in JSON characters: about 4k tokens, well under 10k. */
export const CONFIG_READ_WHOLE_MAX_CHARS = 16_000;
const OUTLINE_KEYS_MAX = 200;
const OUTLINE_IDS_MAX = 200;

function jsonChars(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** Pure. The restart part of a write's answer, without the process details. */
function restartSummary(restart: unknown): Record<string, unknown> {
  if (!isPlainObject(restart)) {
    return { scheduled: false };
  }
  if (restart.noop === true) {
    return { scheduled: false, noop: true };
  }
  if (restart.hot === true) {
    return { scheduled: false, hot: true, ...(Array.isArray(restart.reasons) ? { reasons: restart.reasons } : {}) };
  }
  return {
    scheduled: restart.ok === true,
    ...(typeof restart.delayMs === "number" ? { delayMs: restart.delayMs } : {}),
    ...(restart.coalesced === true ? { coalesced: true } : {}),
    ...(restart.deferred === true ? { deferred: true } : {}),
  };
}

/** Pure. A config write's answer as a tool result: what changed, the new hash and the restart; never the config. */
export function configWriteToolResult(result: unknown): Record<string, unknown> {
  const answer = isPlainObject(result) ? result : {};
  const changes = Array.isArray(answer.changes) ? answer.changes : [];
  return {
    ok: answer.ok !== false,
    changes,
    changeCount: typeof answer.changeCount === "number" ? answer.changeCount : changes.length,
    ...(answer.truncated === true ? { truncated: true } : {}),
    hash: typeof answer.hash === "string" ? answer.hash : null,
    restart: restartSummary(answer.restart),
  };
}

function entryShape(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    const ids = value
      .map((item) => (isPlainObject(item) && typeof item.id === "string" ? item.id : undefined))
      .filter((id): id is string => id !== undefined);
    return {
      type: "array",
      length: value.length,
      chars: jsonChars(value),
      ...(ids.length > 0 ? { ids: ids.slice(0, OUTLINE_IDS_MAX) } : {}),
    };
  }
  if (isPlainObject(value)) {
    return { type: "object", keys: Object.keys(value).length, chars: jsonChars(value) };
  }
  return { type: value === null ? "null" : typeof value, chars: jsonChars(value) };
}

/**
 * Pure. A config value as a read returns it: whole while it is small, otherwise its outline. `path` is the dot path
 * it was read at, empty for the root, and names the narrower paths to ask for.
 */
export function configValueForRead(value: unknown, path: string): { value: unknown } | { outline: unknown } {
  if (jsonChars(value) <= CONFIG_READ_WHOLE_MAX_CHARS) {
    return { value };
  }
  const prefix = path ? `${path}.` : "";
  if (Array.isArray(value)) {
    const shape = entryShape(value);
    return {
      outline: {
        ...shape,
        hint: `Too large to return whole. Read one entry with path "${prefix}<index>".`,
      },
    };
  }
  if (!isPlainObject(value)) {
    return { outline: { ...entryShape(value), hint: "Too large to return whole." } };
  }
  const entries = Object.entries(value);
  return {
    outline: {
      type: "object",
      chars: jsonChars(value),
      keys: Object.fromEntries(entries.slice(0, OUTLINE_KEYS_MAX).map(([key, child]) => [key, entryShape(child)])),
      ...(entries.length > OUTLINE_KEYS_MAX ? { moreKeys: entries.length - OUTLINE_KEYS_MAX } : {}),
      hint: `Too large to return whole. Read a part with path "${prefix}<key>", for example "${prefix}${entries[0]?.[0] ?? "key"}".`,
    },
  };
}

/** Pure. A whole-config read (no path) as a tool result: the file's facts, and its config whole or as an outline. */
export function configSnapshotToolResult(snapshot: unknown): Record<string, unknown> {
  const facts = isPlainObject(snapshot) ? snapshot : {};
  const read = configValueForRead(facts.config, "");
  return {
    ...(typeof facts.path === "string" ? { path: facts.path } : {}),
    ...(typeof facts.hash === "string" ? { hash: facts.hash } : {}),
    ...(typeof facts.valid === "boolean" ? { valid: facts.valid } : {}),
    ...(Array.isArray(facts.issues) && facts.issues.length > 0 ? { issues: facts.issues } : {}),
    ...(Array.isArray(facts.warnings) && facts.warnings.length > 0 ? { warnings: facts.warnings } : {}),
    ...("value" in read ? { config: read.value } : { outline: read.outline }),
  };
}

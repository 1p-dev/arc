import { isDeepStrictEqual } from "node:util";
import { copySessionTokenUsage, type SessionEntry } from "./types.js";

type Field = keyof SessionEntry;

/** A person's (or an agent's) model pick. */
const MODEL_PICK_FIELDS: readonly Field[] = ["providerOverride", "modelOverride"];
/** The account the row names, and what is recorded beside it: written together or not at all. */
const ACCOUNT_FIELDS: readonly Field[] = [
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
  "authProfileMove",
  "fastModeFor",
];
/** The chat's fast mode switch: turned on or off meanwhile, the accounts it is for are the ones written then. */
const FAST_MODE_FIELDS: readonly Field[] = ["fastMode", "fastModeCostShown", "fastModeFor"];
/** What a run records about the model it used. A new pick clears these, so they stay cleared. */
const RUN_MODEL_FIELDS = ["modelProvider", "model", "contextTokens", "repinNotice", "modelAccountByArc"] as const;

function differs(a: SessionEntry, b: SessionEntry, fields: readonly Field[]): boolean {
  return fields.some((field) => !isDeepStrictEqual(a[field], b[field]));
}

/**
 * The row to store for a run that holds its own copy of a chat's row: the live row with only the fields the run changed.
 *
 * `base` is the row as the run last read or wrote it, `run` is the run's copy now, `live` is what is stored. Whatever
 * somebody else changed meanwhile stays, and a model or account picked meanwhile wins over the run's own record of it.
 * The token counts are one measurement: when the run measured, all of them are the run's.
 * A row that has moved on to another session (the chat was reset) is returned as it is.
 */
export function applyRunChanges(params: { base: SessionEntry; run: SessionEntry; live: SessionEntry }): SessionEntry {
  const { base, run, live } = params;
  if (live.sessionId !== base.sessionId) {
    return live;
  }
  const modelPicked = differs(live, base, MODEL_PICK_FIELDS);
  const accountPicked = differs(live, base, ["authProfileOverride", "authProfileOverrideSource"]);
  const kept = new Set<Field>([
    ...(modelPicked ? [...MODEL_PICK_FIELDS, ...RUN_MODEL_FIELDS] : []),
    ...(modelPicked || accountPicked ? ACCOUNT_FIELDS : []),
    ...(differs(live, base, FAST_MODE_FIELDS) ? (["fastModeFor"] as const) : []),
  ]);
  const changes: Partial<Record<Field, unknown>> = {};
  const cleared: Field[] = [];
  for (const field of new Set([...Object.keys(base), ...Object.keys(run)] as Field[])) {
    if (kept.has(field) || isDeepStrictEqual(base[field], run[field])) {
      continue;
    }
    if (run[field] === undefined) {
      cleared.push(field);
    } else {
      changes[field] = run[field];
    }
  }
  const usage = copySessionTokenUsage(run);
  const measured = !isDeepStrictEqual(usage, copySessionTokenUsage(base));
  const next = { ...live, ...changes, ...(measured ? usage : {}) } as SessionEntry;
  for (const field of cleared) {
    delete next[field];
  }
  next.updatedAt = Math.max(live.updatedAt ?? 0, run.updatedAt ?? 0);
  return next;
}

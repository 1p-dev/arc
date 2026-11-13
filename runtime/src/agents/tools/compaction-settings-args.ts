import { Type } from "@sinclair/typebox";
import {
  applyCompactionSettingsPatch,
  COMPACTION_IDLE_PERCENT_RANGE,
  COMPACTION_SUMMARY_PERCENT_RANGE,
  COMPACTION_SUMMARY_TOKENS_RANGE,
  COMPACTION_TRIGGER_PERCENT_RANGE,
  type CompactionSettingsPatch,
  DEFAULT_COMPACTION_IDLE_PERCENT,
  DEFAULT_COMPACTION_SUMMARY_TOKENS,
  DEFAULT_COMPACTION_TRIGGER,
} from "../../config/compaction-settings.js";
import { optionalStringEnum } from "../schema/typebox.js";

// The compaction settings as tool arguments
// (private-repo/1p/plans/session-compaction-strategies/sections/07-agents.md):
// what the `compaction` tool, `sessions_spawn` and `teammate` start take, one
// shape for all three, read into the one shape of config/compaction-settings.ts
// that sessions.patch writes.
//
// Flat scalar fields, because models fill those correctly: with `trigger` an
// untyped field (it is "full" or { percent } in the stored shape), Haiku and
// Sonnet sent `"{\"percent\": 50}"` as a string (Arc's live check, roll 35).
// Union-free, since Gemini flattens a union to its first type and Vertex
// Claude refuses a nested anyOf. The nested shape is still read when a model
// sends it, as an object or as JSON text (`normalizeCompactionSettingsArgs`).

/** The three settings, as `clear` names them. */
export const COMPACTION_SETTINGS = ["trigger", "summary", "idle"] as const;
export type CompactionSettingName = (typeof COMPACTION_SETTINGS)[number];

/** Every flat argument, for refusing a mix with `clear`. */
export const COMPACTION_SETTING_ARGS = [
  "trigger",
  "triggerPercent",
  "summaryTokens",
  "summaryPercent",
  "idleEnabled",
  "idlePercent",
] as const;

const range = (r: { min: number; max: number }) => `${r.min}-${r.max.toLocaleString("en-US")}`;
const integerIn = (r: { min: number; max: number }, description: string) =>
  Type.Optional(Type.Integer({ minimum: r.min, maximum: r.max, description }));
const DEFAULT_TRIGGER_PERCENT = DEFAULT_COMPACTION_TRIGGER === "full" ? undefined : DEFAULT_COMPACTION_TRIGGER.percent;

/** The six flat fields, as tool parameters. */
export function compactionSettingsFields() {
  return {
    trigger: optionalStringEnum(["full"] as const, {
      description: 'Only "full": compact when a request no longer fits. For a share of the window, use triggerPercent.',
    }),
    triggerPercent: integerIn(
      COMPACTION_TRIGGER_PERCENT_RANGE,
      `Compact once the conversation passes this percent (${range(COMPACTION_TRIGGER_PERCENT_RANGE)}) of the room above the base prompt. Built-in default ${DEFAULT_TRIGGER_PERCENT}.`,
    ),
    summaryTokens: /* secret-scan-ok -- token count */ integerIn(
      COMPACTION_SUMMARY_TOKENS_RANGE,
      `Summary size in tokens (${range(COMPACTION_SUMMARY_TOKENS_RANGE)}; built-in default ${DEFAULT_COMPACTION_SUMMARY_TOKENS.toLocaleString("en-US")}). Give this or summaryPercent.`,
    ),
    summaryPercent: integerIn(
      COMPACTION_SUMMARY_PERCENT_RANGE,
      `Summary size as a percent of the window (${range(COMPACTION_SUMMARY_PERCENT_RANGE)}). Give this or summaryTokens.`,
    ),
    idleEnabled: Type.Optional(
      Type.Boolean({
        description:
          "Compact while the session sits unused, just before the provider's prompt cache for it expires, so its next turn sends a small context. Off by default for a session an agent starts; turn it on for a long-lived worker.",
      }),
    ),
    idlePercent: integerIn(
      COMPACTION_IDLE_PERCENT_RANGE,
      `Compact while idle only past this percent (${range(COMPACTION_IDLE_PERCENT_RANGE)}) of the room above the base prompt. Built-in default ${DEFAULT_COMPACTION_IDLE_PERCENT}.`,
    ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** An object, or JSON text of one, as models send the nested shape; undefined for anything else. */
export function readObjectArgument(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) {
    return value;
  }
  if (typeof value !== "string" || !value.trim().startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Only these keys, and at least one of them. */
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length > 0 && Object.keys(value).every((key) => keys.includes(key));

const INTEGER_ARGS = ["triggerPercent", "summaryTokens", "summaryPercent", "idlePercent"] as const;

/** A whole number sent as text ("50", "50%") as the number; anything else as it came. */
function readIntegerText(value: unknown): unknown {
  const match = typeof value === "string" ? /^\s*(\d{1,7})\s*%?\s*$/.exec(value) : null;
  return match ? Number(match[1]) : value;
}

/** "true" or "false" sent as text as the boolean; anything else as it came. */
function readBooleanText(value: unknown): unknown {
  const text = typeof value === "string" ? value.trim().toLowerCase() : undefined;
  return text === "true" ? true : text === "false" ? false : value;
}

/**
 * Pure. The forms models send, read as the flat fields before the schema
 * check: the nested shape (`trigger: { percent }`, `summary: { tokens |
 * percent }`, `idle: { enabled, percent }` or `idle: true`) as objects or JSON
 * text, and a number or a boolean sent as text. A nested key is moved only
 * when it holds exactly that shape and its flat fields are absent; anything
 * else is left for the schema to refuse by name. The same arguments come back
 * when nothing changed.
 */
export function normalizeCompactionSettingsArgs(args: unknown): unknown {
  if (!isRecord(args)) {
    return args;
  }
  const out: Record<string, unknown> = { ...args };
  let moved = false;
  const trigger = out.trigger === "full" ? undefined : readObjectArgument(out.trigger);
  if (trigger && onlyKeys(trigger, ["percent"]) && out.triggerPercent === undefined) {
    out.triggerPercent = trigger.percent;
    delete out.trigger;
    moved = true;
  }
  const summary = readObjectArgument(out.summary);
  if (
    summary &&
    onlyKeys(summary, ["tokens", "percent"]) &&
    out.summaryTokens === undefined &&
    out.summaryPercent === undefined
  ) {
    Object.assign(out, {
      ...(summary.tokens !== undefined ? { summaryTokens: /* secret-scan-ok -- token count */ summary.tokens } : {}),
      ...(summary.percent !== undefined ? { summaryPercent: summary.percent } : {}),
    });
    delete out.summary;
    moved = true;
  }
  const idle = typeof out.idle === "boolean" ? { enabled: out.idle } : readObjectArgument(out.idle);
  if (
    idle &&
    onlyKeys(idle, ["enabled", "percent"]) &&
    out.idleEnabled === undefined &&
    out.idlePercent === undefined
  ) {
    Object.assign(out, {
      ...(idle.enabled !== undefined ? { idleEnabled: idle.enabled } : {}),
      ...(idle.percent !== undefined ? { idlePercent: idle.percent } : {}),
    });
    delete out.idle;
    moved = true;
  }
  for (const key of INTEGER_ARGS) {
    const read = readIntegerText(out[key]);
    if (read !== out[key]) {
      out[key] = read;
      moved = true;
    }
  }
  const enabled = readBooleanText(out.idleEnabled);
  if (enabled !== out.idleEnabled) {
    out.idleEnabled = enabled;
    moved = true;
  }
  return moved ? out : args;
}

export type CompactionSettingsArgs =
  | { ok: true; patch: Exclude<CompactionSettingsPatch, null>; settings: CompactionSettingName[] }
  | { ok: false; error: string };

/**
 * Pure. The flat fields as a `compaction` patch, checked by the applier
 * `sessions.patch` runs, so a value the writer would refuse is refused here
 * with the writer's own message. No fields is an empty patch.
 */
export function readCompactionSettingsArgs(args: Record<string, unknown>): CompactionSettingsArgs {
  // A nested key the lift could not read: never ignored, since the call would
  // answer as if it had changed something.
  if (args.summary !== undefined || args.idle !== undefined) {
    return {
      ok: false,
      error: "Set the summary with summaryTokens or summaryPercent, and idle with idleEnabled and idlePercent.",
    };
  }
  if (args.trigger !== undefined && args.triggerPercent !== undefined) {
    return { ok: false, error: 'Give trigger "full" or triggerPercent, not both.' };
  }
  if (args.summaryTokens !== undefined && args.summaryPercent !== undefined) {
    return { ok: false, error: "Give summaryTokens or summaryPercent, not both." };
  }
  const patch: Record<string, unknown> = {
    ...(args.trigger !== undefined ? { trigger: args.trigger } : {}),
    ...(args.triggerPercent !== undefined ? { trigger: { percent: args.triggerPercent } } : {}),
    ...(args.summaryTokens !== undefined
      ? { summary: { tokens: /* secret-scan-ok -- token count */ args.summaryTokens } }
      : {}),
    ...(args.summaryPercent !== undefined ? { summary: { percent: args.summaryPercent } } : {}),
    ...(args.idleEnabled !== undefined || args.idlePercent !== undefined
      ? {
          idle: {
            ...(args.idleEnabled !== undefined ? { enabled: args.idleEnabled } : {}),
            ...(args.idlePercent !== undefined ? { percent: args.idlePercent } : {}),
          },
        }
      : {}),
  };
  const applied = applyCompactionSettingsPatch(undefined, patch as CompactionSettingsPatch);
  if (!applied.ok) {
    return { ok: false, error: `${applied.error}.` };
  }
  const settings = COMPACTION_SETTINGS.filter((name) => patch[name] !== undefined);
  return { ok: true, patch: patch as Exclude<CompactionSettingsPatch, null>, settings };
}

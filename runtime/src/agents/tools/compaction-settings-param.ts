import { Type } from "@sinclair/typebox";
import {
  applyCompactionSettingsPatch,
  COMPACTION_IDLE_PERCENT_RANGE,
  COMPACTION_SUMMARY_PERCENT_RANGE,
  COMPACTION_SUMMARY_TOKENS_RANGE,
  COMPACTION_TRIGGER_PERCENT_RANGE,
  DEFAULT_COMPACTION_IDLE_PERCENT,
  type CompactionSettings,
} from "../../config/compaction-settings.js";
import { type InsideTurnCaller, type InsideTurnRefusal, readInsideTurnRefusal } from "./inside-turn.js";

// The compaction settings a tool takes for a session
// (private-repo/1p/plans/session-compaction-strategies/sections/07-agents.md):
// the one shape of config/compaction-settings.ts, written by sessions.patch,
// before the new session's first turn for a tool that creates one, and later
// by the `compaction` tool.

const integerIn = (range: { min: number; max: number }) => Type.Integer({ minimum: range.min, maximum: range.max });

/**
 * The three fields of the one shape, as tool parameters. Union-free, since
 * some providers refuse a nested anyOf in a tool schema: `trigger` takes a
 * string or an object, so it is described and not typed, and `summary` lists
 * both of its forms. The values are checked by the session's own writer's
 * applier (`readCompactionSettingsParam`, and the `compaction` tool's check).
 */
export function compactionSettingsFields() {
  return {
    trigger: Type.Optional(
      Type.Unknown({
        description: `"full": compact when a request no longer fits. { "percent": ${COMPACTION_TRIGGER_PERCENT_RANGE.min}-${COMPACTION_TRIGGER_PERCENT_RANGE.max} }: once the conversation passes that share of the room above the base prompt.`,
      }),
    ),
    summary: Type.Optional(
      Type.Object(
        {
          tokens: /* secret-scan-ok -- token count */ Type.Optional(integerIn(COMPACTION_SUMMARY_TOKENS_RANGE)),
          percent: Type.Optional(integerIn(COMPACTION_SUMMARY_PERCENT_RANGE)),
        },
        {
          additionalProperties: false,
          description: "Summary size: tokens, or percent of the window; one of the two.",
        },
      ),
    ),
    idle: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean()),
          percent: Type.Optional(integerIn(COMPACTION_IDLE_PERCENT_RANGE)),
        },
        {
          additionalProperties: false,
          description: `While the session sits unused, compact it just before the provider's prompt cache for it expires, if past percent of the room above the base prompt (default ${DEFAULT_COMPACTION_IDLE_PERCENT}), so its next turn sends a small context. Off by default for a session you start: turn it on for a long-lived worker that waits between tasks.`,
        },
      ),
    ),
  };
}

/** The `compaction` parameter of a tool that creates a session: the three fields in one object. */
export function compactionSettingsParameter(lead?: string) {
  return Type.Optional(
    Type.Object(compactionSettingsFields(), {
      additionalProperties: false,
      description: `${lead ? `${lead} ` : ""}The new session's compaction settings, set before its first turn. Omit for the defaults.`,
    }),
  );
}

/**
 * Why this turn may not give a new session compaction settings, in words for
 * the agent, or undefined when it may. The `compaction` tool's rule
 * (`inside-turn.ts`): a turn from outside this installation, or one that
 * cannot show it is not (no run facts, a sandboxed session, a remote peer's
 * turn), may not decide what a session costs. A caller with no facts at all is
 * refused.
 */
export function compactionSettingsTurnRefusal(
  turn: InsideTurnCaller | undefined,
): { reason: InsideTurnRefusal; message: string } | undefined {
  const reason: InsideTurnRefusal | undefined = turn?.sessionKey?.trim() ? readInsideTurnRefusal(turn) : "reach";
  if (!reason) {
    return undefined;
  }
  return {
    reason,
    message:
      reason === "reach"
        ? "compaction is not available to this turn: a sandboxed session, a turn a remote peer started and a chat another instance opened cannot set compaction settings. Remove compaction. No session was created."
        : "This turn came from outside this installation (a channel contact, a hook or an app on the API), so it cannot set compaction settings. Remove compaction. No session was created.",
  };
}

/**
 * Pure. The `compaction` argument as the settings to write, checked by the
 * applier `sessions.patch` runs, so a value it would refuse is refused before
 * any session exists. Absent or null is no settings.
 */
export function readCompactionSettingsParam(
  value: unknown,
): { ok: true; settings?: CompactionSettings } | { ok: false; message: string } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  const applied = applyCompactionSettingsPatch(undefined, value as Parameters<typeof applyCompactionSettingsPatch>[1]);
  if (!applied.ok) {
    return { ok: false, message: `${applied.error}. No session was created.` };
  }
  return applied.settings ? { ok: true, settings: applied.settings } : { ok: true };
}

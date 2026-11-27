import { Type } from "@sinclair/typebox";
import { applyCompactionSettingsPatch, type CompactionSettings } from "../../config/compaction-settings.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import {
  COMPACTION_SETTING_ARGS,
  compactionSettingsFields,
  normalizeCompactionSettingsArgs,
  readCompactionSettingsArgs,
} from "./compaction-settings-args.js";
import {
  type InsideTurnCaller,
  type InsideTurnRefusal,
  OUTSIDE_TURN_WHO,
  readInsideTurnRefusal,
} from "./inside-turn.js";
import { insideSessionMayDrive } from "./policy/inside-session.js";
import { readObjectArgument } from "./tool-argument-coercion.js";

// The compaction settings a tool that creates a session takes for it
// (private-repo/1p/plans/session-compaction-strategies/sections/07-agents.md#settings-at-creation):
// the flat fields of `compaction-settings-args.ts` in one object, written by
// sessions.patch before the new session's first turn.

/** The `compaction` parameter of a tool that creates a session: the flat fields in one object. */
export function compactionSettingsParameter(lead?: string) {
  return Type.Optional(
    Type.Object(compactionSettingsFields(), {
      additionalProperties: false,
      description: `${lead ? `${lead} ` : ""}The new session's compaction settings, set before its first turn. Omit for the defaults.`,
    }),
  );
}

/**
 * Pure. A creating tool's `prepareArguments`: the `compaction` argument as an
 * object, when a model sent it as JSON text, with the nested shape inside it
 * moved onto the flat fields (`normalizeCompactionSettingsArgs`). The same
 * arguments come back when nothing changed.
 */
export function normalizeCompactionArgument(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const record = args as Record<string, unknown>;
  const value = readObjectArgument(record.compaction) ?? record.compaction;
  const lifted = normalizeCompactionSettingsArgs(value);
  return lifted === record.compaction ? args : { ...record, compaction: lifted };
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
  if (!reason || (reason === "outside" && turn && passedOnToInsideSession(turn))) {
    return undefined;
  }
  return {
    reason,
    message:
      reason === "reach"
        ? "compaction is not available to this turn: a sandboxed session, a turn a remote peer started and a chat another instance opened cannot set compaction settings. Remove compaction. No session was created."
        : `${OUTSIDE_TURN_WHO}, so it cannot set compaction settings. Remove compaction. No session was created.`,
  };
}

/**
 * Whether a turn refused as outside only carries an outside label another session passed on to it, into a session the
 * inside rule lets drive (T-7b765b4d77f5). A teammate message stamps the sending turn's origin, so a lead woken from a
 * chain that began outside (a customer ticket relayed by the operator's chat) holds the outside label, and could not
 * set a helper's compaction. What a helper costs follows whoever may start it (the Arc lead, 27 Nov 2026): this
 * installation's own agents, from any turn. The outside party's own turn (its origin entered this session itself), a
 * turn with no origin or with marks, and a contact's, group's, hosted, sandboxed or public session stay refused. The
 * harness and paired-computer reach keep the outside label as Frank's rule says: this reads it only here.
 */
function passedOnToInsideSession(turn: InsideTurnCaller): boolean {
  const origin = readRunTurnOrigin(turn.runId);
  if (
    !origin.passedOn ||
    origin.origin === undefined ||
    origin.unreadable ||
    origin.doorDefault ||
    origin.sessionRefused
  ) {
    return false;
  }
  return insideSessionMayDrive(turn.sessionKey);
}

/**
 * Pure. The `compaction` argument as the settings to write, checked by the
 * applier `sessions.patch` runs, so a value it would refuse is refused before
 * any session exists. Absent or null is no settings. Read through the same
 * lift as `prepareArguments`, for a caller that runs the tool directly.
 */
export function readCompactionSettingsParam(
  value: unknown,
): { ok: true; settings?: CompactionSettings } | { ok: false; message: string } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  const lifted = normalizeCompactionSettingsArgs(readObjectArgument(value) ?? value);
  if (!lifted || typeof lifted !== "object" || Array.isArray(lifted)) {
    return { ok: false, message: "compaction is an object of the settings to set. No session was created." };
  }
  const unknown = Object.keys(lifted).filter(
    (key) => !(COMPACTION_SETTING_ARGS as readonly string[]).includes(key) && key !== "summary" && key !== "idle",
  );
  if (unknown.length > 0) {
    return {
      ok: false,
      message: `compaction takes ${COMPACTION_SETTING_ARGS.join(", ")}, and not ${unknown.join(", ")}. No session was created.`,
    };
  }
  const read = readCompactionSettingsArgs(lifted as Record<string, unknown>);
  if (!read.ok) {
    return { ok: false, message: `${read.error} No session was created.` };
  }
  const applied = applyCompactionSettingsPatch(undefined, read.patch);
  return applied.ok && applied.settings ? { ok: true, settings: applied.settings } : { ok: true };
}

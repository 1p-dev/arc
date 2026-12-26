import { Type } from "@sinclair/typebox";
import type { CompactionSettingsPatch } from "../../config/compaction-settings.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { CompactionSettingsRead } from "../compaction-settings-read.js";
import { stringEnum } from "../schema/typebox.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { jsonResult } from "./common.js";
import {
  COMPACTION_SETTING_ARGS,
  COMPACTION_SETTINGS,
  type CompactionSettingName,
  compactionSettingsFields,
  normalizeCompactionSettingsArgs,
  readCompactionSettingsArgs,
} from "./compaction-settings-args.js";
import { resolveCompactionTarget } from "./compaction-tool-target.js";
import { INSIDE_TURN_WHO, type InsideTurnCaller, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "./inside-turn.js";
import {
  describeOperatorDeviceDenial,
  isUnverifiedTurnOrigin,
  UNVERIFIED_TURN_ORIGIN_NEXT_STEP,
} from "./policy/operator-devices.js";
import { isGatewayInvalidRequestRefusal } from "./tool-refusal.js";

/**
 * `compaction`: an agent reads and changes a session's compaction settings
 * (private-repo/1p/plans/session-compaction-strategies/sections/07-agents.md#the-tool).
 * Deferred: loadable by every active agent, never force-loaded. Its guide is
 * the `compaction-settings` skill, which a load of the tool by name brings
 * (`metadata.player-one.guides`, agents/skills/pairings/). It has no rules of
 * its own beyond whom it may act on:
 *
 * - The read is `sessions.compaction.get`, the read the chat settings modal
 *   shows (`agents/compaction-settings-read.ts`).
 * - The write is `sessions.patch { compaction }` marked as the agent's, the
 *   writer the UI uses, so a value is checked and clamped where the
 *   operator's is, and the session is told of the change. A value the writer
 *   would refuse is refused here first, with the writer's own message. The
 *   arguments are the flat fields `sessions_spawn` and `teammate` take
 *   (`compaction-settings-args.ts`).
 * - The reach is the calling session and any session below it in its own
 *   tree, proved by the stored links (`compaction-tool-target.ts`).
 * - A turn from outside this installation, a sandboxed session, a remote
 *   peer's turn and a tool built without its run's facts act on nothing, as
 *   with pins (`inside-turn.ts`): the settings decide what a session costs.
 *
 * Compacting now is `oc_subagents` with action "compact".
 */

export const COMPACTION_TOOL_NAME = "compaction";

const COMPACTION_ACTIONS = ["read", "set", "clear"] as const;
type CompactionAction = (typeof COMPACTION_ACTIONS)[number];

const log = createSubsystemLogger("agents/compaction-tool");

const DESCRIPTION =
  "Read and change a session's compaction settings: when it compacts, how large its summary is, and whether it compacts while idle. Read its guide, the compaction-settings skill, before you change one. " +
  "Acts on your own session, or with target on a session below you. " +
  "action=read: the session's own values, the defaults, the values in force and where each comes from, what they come to in tokens on its model, and why idle does or does not apply; answer questions about the settings from it. " +
  'action=set changes only the fields given, such as {"action":"set","triggerPercent":50}; action=clear puts the settings in fields, or all three, back to the default. Both answer with the read; a change applies from the next run. ' +
  'To compact now, use oc_subagents action "compact".';

const CompactionInput = Type.Object(
  {
    action: stringEnum(COMPACTION_ACTIONS, {
      description:
        "read: the settings and what they come to. set: change the fields given. clear: back to the default.",
    }),
    target: Type.Optional(
      Type.String({
        minLength: 1,
        description: "A session below you, by its session key or label. Omit for your own session.",
      }),
    ),
    ...compactionSettingsFields(),
    fields: Type.Optional(
      Type.Array(stringEnum(COMPACTION_SETTINGS), {
        minItems: 1,
        uniqueItems: true,
        description:
          "clear: the settings to put back to the default: trigger, summary or idle. Omit to clear all three.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type CompactionToolContext = Partial<InsideTurnCaller> & { config?: PlayerOneConfig };

const NOT_AVAILABLE =
  "compaction is not available to this session: a sandboxed session, a turn a remote peer started and a chat another instance opened cannot change compaction settings.";
const FROM_OUTSIDE = `${OUTSIDE_TURN_WHO}, so it cannot read or change compaction settings. ${INSIDE_TURN_WHO}`;

const UNCONFIRMED_WRITE =
  "The gateway did not confirm the change, so the settings may or may not be saved. Check with action=read, and send the same call again if they are not: sending it twice does no harm.";

type BuiltPatch =
  | { ok: true; patch: CompactionSettingsPatch; fields: CompactionSettingName[] }
  | { ok: false; error: string };

/** Pure. The `compaction` patch an action asks for, checked by the writer's own applier. */
export function buildCompactionPatch(action: "set" | "clear", params: Record<string, unknown>): BuiltPatch {
  const given = COMPACTION_SETTING_ARGS.filter((arg) => params[arg] !== undefined);
  if (action === "clear") {
    if (given.length > 0 || params.summary !== undefined || params.idle !== undefined) {
      return { ok: false, error: "clear takes fields, not values: use set to change a value." };
    }
    if (params.fields === undefined) {
      return { ok: true, patch: null, fields: [...COMPACTION_SETTINGS] };
    }
    const fields = Array.isArray(params.fields) ? params.fields : [];
    if (fields.length === 0 || fields.some((field) => !COMPACTION_SETTINGS.includes(field as CompactionSettingName))) {
      return { ok: false, error: "fields lists trigger, summary or idle." };
    }
    const named = [...new Set(fields as CompactionSettingName[])];
    const patch = Object.fromEntries(named.map((field) => [field, null])) as CompactionSettingsPatch;
    return { ok: true, patch, fields: named };
  }
  if (params.fields !== undefined) {
    return { ok: false, error: `fields is for clear: set takes ${COMPACTION_SETTING_ARGS.join(", ")}.` };
  }
  const read = readCompactionSettingsArgs(params);
  if (!read.ok) {
    return read;
  }
  if (read.settings.length === 0) {
    return { ok: false, error: `set needs at least one of ${COMPACTION_SETTING_ARGS.join(", ")}.` };
  }
  return { ok: true, patch: read.patch, fields: read.settings };
}

type CompactionReadAnswer = { ok: true; key: string; sessionId?: string } & CompactionSettingsRead;

async function readSettings(key: string): Promise<{ sessionKey: string } & CompactionSettingsRead> {
  const {
    ok: _ok,
    key: sessionKey,
    sessionId: _sessionId,
    ...read
  } = await callGateway<CompactionReadAnswer>({
    method: "sessions.compaction.get",
    params: { key },
    timeoutMs: 10_000,
  });
  return { sessionKey, ...read };
}

function refusalOf(err: unknown, fallback: string): string {
  return isGatewayInvalidRequestRefusal(err) && err instanceof Error && err.message ? err.message : fallback;
}

export function createCompactionTool(caller: CompactionToolContext) {
  return {
    name: COMPACTION_TOOL_NAME,
    label: "Compaction",
    description: DESCRIPTION,
    parameters: CompactionInput,
    // The nested shape a model may send, as objects or JSON text, read onto
    // the flat fields before the schema check (tool-arguments.ts).
    prepareArguments: normalizeCompactionSettingsArgs,
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const sessionKey = caller.sessionKey?.trim();
      if (!sessionKey) {
        return jsonResult({ status: "error", error: "This run has no session to read or change settings for." });
      }
      const turn = readInsideTurnRefusal({ ...caller, sessionKey });
      if (turn) {
        const runOrigin = turn === "outside" ? readRunTurnOrigin(caller.runId) : undefined;
        log.info("compaction settings refused", {
          evt: "compaction-settings-refused",
          caller: sessionKey,
          reason: turn,
          ...(runOrigin?.unverifiedReason ? { unverified: runOrigin.unverifiedReason } : {}),
        });
        const error =
          turn === "reach"
            ? NOT_AVAILABLE
            : isUnverifiedTurnOrigin(runOrigin)
              ? `This turn cannot read or change compaction settings because ${describeOperatorDeviceDenial("passed-on", runOrigin)}. ${INSIDE_TURN_WHO} ${UNVERIFIED_TURN_ORIGIN_NEXT_STEP}`
              : FROM_OUTSIDE;
        return jsonResult({ status: "forbidden", error });
      }
      const action = params.action as CompactionAction;
      if (!COMPACTION_ACTIONS.includes(action)) {
        return jsonResult({ status: "error", error: "action is read, set or clear." });
      }
      const args = normalizeCompactionSettingsArgs(params) as Record<string, unknown>;
      const built = action === "read" ? undefined : buildCompactionPatch(action, args);
      if (built && !built.ok) {
        return jsonResult({ status: "error", error: `${built.error} Nothing was changed.` });
      }
      const target = resolveCompactionTarget({
        cfg: caller.config ?? loadConfig(),
        callerSessionKey: sessionKey,
        target: params.target,
      });
      if (!target.ok) {
        log.info("compaction settings refused", {
          evt: "compaction-settings-refused",
          caller: sessionKey,
          reason: target.reason,
        });
        return jsonResult({ status: "forbidden", error: target.error });
      }
      if (built) {
        try {
          await callGateway({
            method: "sessions.patch",
            params: { key: target.key, compaction: built.patch, initiatedBy: "agent" },
            timeoutMs: 10_000,
          });
        } catch (err) {
          if (isGatewayInvalidRequestRefusal(err)) {
            const error = refusalOf(err, "The settings were refused.");
            return jsonResult({ status: "error", error: `${error} Nothing was changed.` });
          }
          // Not a refusal: the gateway gave no answer in time, or failed. The write may still have landed.
          log.warn("compaction settings not confirmed", {
            evt: "compaction-settings-unconfirmed",
            caller: sessionKey,
            session: target.key,
            action,
            code: (err as { gatewayCode?: unknown } | undefined)?.gatewayCode,
            error: err instanceof Error ? err.message : String(err),
          });
          return jsonResult({ status: "error", error: UNCONFIRMED_WRITE });
        }
        log.info("compaction settings changed", {
          evt: "compaction-settings-changed",
          caller: sessionKey,
          session: target.key,
          action,
          fields: built.fields.join(","),
        });
      }
      try {
        return jsonResult({ status: "ok", action, ...(await readSettings(target.key)) });
      } catch (err) {
        const error = refusalOf(err, "The settings could not be read.");
        return built
          ? jsonResult({ status: "ok", action, sessionKey: target.key, note: `Saved. ${error}` })
          : jsonResult({ status: "error", error });
      }
    },
  };
}

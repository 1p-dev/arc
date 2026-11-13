import { Type } from "@sinclair/typebox";
import { applyCompactionSettingsPatch, type CompactionSettingsPatch } from "../../config/compaction-settings.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { CompactionSettingsRead } from "../compaction-settings-read.js";
import { stringEnum } from "../schema/typebox.js";
import { jsonResult } from "./common.js";
import { compactionSettingsFields } from "./compaction-settings-param.js";
import { resolveCompactionTarget } from "./compaction-tool-target.js";
import { type InsideTurnCaller, readInsideTurnRefusal } from "./inside-turn.js";
import { isGatewayInvalidRequestRefusal } from "./tool-refusal.js";

/**
 * `compaction`: an agent reads and changes a session's compaction settings
 * (private-repo/1p/plans/session-compaction-strategies/sections/07-agents.md#the-tool).
 * Deferred: loadable by every active agent, never force-loaded. It has no
 * rules of its own beyond whom it may act on:
 *
 * - The read is `sessions.compaction.get`, the read the chat settings modal
 *   shows (`agents/compaction-settings-read.ts`).
 * - The write is `sessions.patch { compaction }` marked as the agent's, the
 *   writer the UI uses, so a value is checked and clamped where the
 *   operator's is, and the session is told of the change. A value the writer
 *   would refuse is refused here first, with the writer's own message.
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
const COMPACTION_FIELDS = ["trigger", "summary", "idle"] as const;
type CompactionAction = (typeof COMPACTION_ACTIONS)[number];
type CompactionField = (typeof COMPACTION_FIELDS)[number];

const log = createSubsystemLogger("agents/compaction-tool");

const DESCRIPTION =
  "Read and change a session's compaction settings: when it compacts (trigger), how large its summary is (summary), and whether it compacts while idle (idle). " +
  "It acts on your own session, or with target on a session below you, one you or your workers started. " +
  "action=read shows the session's own values, the defaults, the values in force with where each comes from, what they come to in tokens on its model, and whether idle applies and why not. " +
  "action=set changes the fields you give and keeps the rest; action=clear puts the fields you name, or all three, back to the default. Both answer with the read after the change, which applies from the session's next turn. " +
  'To compact now, use oc_subagents with action "compact".';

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
      Type.Array(stringEnum(COMPACTION_FIELDS), {
        minItems: 1,
        uniqueItems: true,
        description: "clear: the fields to put back to the default. Omit to clear all three.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type CompactionToolContext = Partial<InsideTurnCaller> & { config?: PlayerOneConfig };

const NOT_AVAILABLE =
  "compaction is not available to this session: a sandboxed session, a turn a remote peer started and a chat another instance opened cannot change compaction settings.";
const FROM_OUTSIDE =
  "This turn came from outside this installation (a channel contact, a hook or an app on the API), so it cannot read or change compaction settings. The operator, a timer or a teammate can.";

type BuiltPatch =
  | { ok: true; patch: CompactionSettingsPatch; fields: CompactionField[] }
  | { ok: false; error: string };

/** Pure. The `compaction` patch an action asks for, checked by the writer's own applier. */
export function buildCompactionPatch(action: "set" | "clear", params: Record<string, unknown>): BuiltPatch {
  const given = COMPACTION_FIELDS.filter((field) => params[field] !== undefined);
  if (action === "clear") {
    if (given.length > 0) {
      return { ok: false, error: "clear takes fields, not values: use set to change a value." };
    }
    if (params.fields === undefined) {
      return { ok: true, patch: null, fields: [...COMPACTION_FIELDS] };
    }
    const fields = Array.isArray(params.fields) ? params.fields : [];
    if (fields.length === 0 || fields.some((field) => !COMPACTION_FIELDS.includes(field as CompactionField))) {
      return { ok: false, error: "fields lists trigger, summary or idle." };
    }
    const named = [...new Set(fields as CompactionField[])];
    const patch = Object.fromEntries(named.map((field) => [field, null])) as CompactionSettingsPatch;
    return { ok: true, patch, fields: named };
  }
  if (params.fields !== undefined) {
    return { ok: false, error: "fields is for clear: set takes trigger, summary or idle." };
  }
  if (given.length === 0) {
    return { ok: false, error: "set needs at least one of trigger, summary or idle." };
  }
  const patch = Object.fromEntries(given.map((field) => [field, params[field]])) as CompactionSettingsPatch;
  const applied = applyCompactionSettingsPatch(undefined, patch);
  return applied.ok ? { ok: true, patch, fields: given } : { ok: false, error: `${applied.error}.` };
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
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const sessionKey = caller.sessionKey?.trim();
      if (!sessionKey) {
        return jsonResult({ status: "error", error: "This run has no session to read or change settings for." });
      }
      const turn = readInsideTurnRefusal({ ...caller, sessionKey });
      if (turn) {
        log.info("compaction settings refused", {
          evt: "compaction-settings-refused",
          caller: sessionKey,
          reason: turn,
        });
        return jsonResult({ status: "forbidden", error: turn === "reach" ? NOT_AVAILABLE : FROM_OUTSIDE });
      }
      const action = params.action as CompactionAction;
      if (!COMPACTION_ACTIONS.includes(action)) {
        return jsonResult({ status: "error", error: "action is read, set or clear." });
      }
      const built = action === "read" ? undefined : buildCompactionPatch(action, params);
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
          const error = refusalOf(err, "The settings could not be saved.");
          return jsonResult({ status: "error", error: `${error} Nothing was changed.` });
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

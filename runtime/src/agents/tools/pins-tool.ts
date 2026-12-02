import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MAX_PINS } from "../../sessions/pinned-files.js";
import { PIN_KINDS, PIN_TRIGGERS, type PinKind, readPinTriggers } from "../../sessions/session-pins.js";
import { addPin, listPins, type PinContext, removePin, updatePinTriggers } from "../pins/pins-service.js";
import { readPinTargetEntry } from "../pins/pins-store.js";
import { confirmPostCompactionHold } from "../pins/post-compaction-hold.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { jsonResult } from "./common.js";
import { INSIDE_TURN_WHO, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "./inside-turn.js";

/**
 * `pins`: what stays with a session (operator, 2026-11-10). Deferred: loadable
 * by every active agent and in the `arc` toolset, never force-loaded. It acts
 * on the calling session only: "who may pin is any agent, they do it
 * themselves, or their managers can do it during creation" (operator,
 * 2026-11-10), so a manager pins for a session through `teammate` start, and
 * later tells it. Everything a pin does is `pins/pins-service.ts`.
 *
 * What stays faces outside: a sandboxed session, a turn a remote peer
 * started, a chat another instance opened and a tool built without its run's
 * facts (the HTTP `/tools/invoke` route) use no pins at all
 * (`agents/subagent-reach.ts`), and only a turn from inside this installation
 * pins (`pins/turn-origin-is-operator.ts`), never one a channel contact, a hook or an
 * app on the API sent.
 */

export const PINS_TOOL_NAME = "pins";

const log = createSubsystemLogger("agents/pins");

const DESCRIPTION =
  "Pin files, texts, skills and tools to your own session so they survive every compaction. " +
  "Pinned files and texts are given in full at the start of your next run and after compaction; pinned skills stay in the prompt (as skills_load with persistent, not repeated while held); pinned tools load as tools_load loads them. " +
  'Triggers such as ["pre-compaction"] remind you before compaction and require confirmedPins on oc_subagents compact; ["post-compaction"] holds the next message after compaction until you confirm with action=confirm and confirmedPins. ' +
  "action=list shows every pin with its id, triggers, who pinned it and when, and each pin's size; add, update and remove return the resulting pin list. " +
  `Up to ${MAX_PINS} files, texts and skills (150 KB total; warned past 64 KB because every pin is given again after each compaction); tools do not count toward either limit. ` +
  "To change a pinned file, edit it; to pin for a session you start, pass pins in teammate start.";

const PinsInput = Type.Object(
  {
    action: stringEnum(["list", "add", "update", "remove", "confirm"] as const, {
      description:
        "list: every pin. add: pin one thing. update: set triggers on a pin by id. remove: unpin one, by id. confirm: confirm due post-compaction pins to release the after-compaction hold.",
    }),
    kind: optionalStringEnum(PIN_KINDS, { description: "add (required): file, text, skill or tool." }),
    value: Type.Optional(
      Type.String({
        minLength: 1,
        description: "add (required): a workspace path, the text, a skill name, or a tool name or toolset id.",
      }),
    ),
    triggers: Type.Optional(
      Type.Array(stringEnum(PIN_TRIGGERS), {
        description:
          'add/update: optional triggers for a file, text or skill (["pre-compaction"], ["post-compaction"], or both; [] clears triggers). Never tools.',
      }),
    ),
    id: Type.Optional(Type.String({ minLength: 1, description: "update/remove (required): the pin's id from list." })),
    confirmedPins: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        description:
          "confirm (required): ids of this session's post-compaction pinned directives you have reviewed and followed after compaction.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type PinsToolContext = {
  sessionKey: string;
  sandboxed?: boolean;
  runId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  config?: PlayerOneConfig;
};

const NOT_AVAILABLE =
  "pins is not available to this session: a sandboxed session, a turn a remote peer started and a chat another instance opened cannot pin.";
const FROM_OUTSIDE = `${OUTSIDE_TURN_WHO}, so it cannot pin. ${INSIDE_TURN_WHO}`;

/** Why this turn may not pin, or undefined when it may. */
function turnRefusal(caller: PinsToolContext): { reason: string; error: string } | undefined {
  const reason = readInsideTurnRefusal(caller);
  return reason ? { reason, error: reason === "reach" ? NOT_AVAILABLE : FROM_OUTSIDE } : undefined;
}

async function act(params: Record<string, unknown>, ctx: PinContext): Promise<Record<string, unknown>> {
  const id = typeof params.id === "string" ? params.id.trim() : undefined;
  if (params.action === "list") {
    return { ...(await listPins(ctx)) };
  }
  if (params.action === "remove") {
    return id
      ? { ...(await removePin(ctx, id)) }
      : { ok: false, message: "remove needs id: the pin's id from pins(action=list)." };
  }
  if (params.action === "update") {
    if (!id) {
      return { ok: false, message: "update needs id: the pin's id from pins(action=list)." };
    }
    const parsedTriggers = readPinTriggers(params.triggers);
    if (!parsedTriggers.ok || !parsedTriggers.specified) {
      return {
        ok: false,
        message: parsedTriggers.ok
          ? "update needs triggers: an array of trigger names (or [] to clear)."
          : parsedTriggers.message,
      };
    }
    return { ...(await updatePinTriggers(ctx, id, parsedTriggers.triggers)) };
  }
  const value = typeof params.value === "string" ? params.value : "";
  if (!PIN_KINDS.includes(params.kind as PinKind) || !value.trim()) {
    return { ok: false, message: "add needs kind (file, text, skill or tool) and value." };
  }
  const parsedTriggers = readPinTriggers(params.triggers, params.kind as PinKind);
  if (!parsedTriggers.ok) {
    return { ok: false, message: parsedTriggers.message };
  }
  return {
    ...(await addPin(ctx, {
      kind: params.kind as PinKind,
      value: params.kind === "text" ? value : value.trim(),
      ...(parsedTriggers.specified ? { triggers: parsedTriggers.triggers } : {}),
    })),
  };
}

export function createPinsTool(caller: Partial<PinsToolContext>) {
  return {
    name: PINS_TOOL_NAME,
    label: "Pins",
    description: DESCRIPTION,
    parameters: PinsInput,
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const sessionKey = caller.sessionKey?.trim();
      if (!sessionKey) {
        return jsonResult({ status: "error", error: "This run has no session to pin for." });
      }
      if (params.action === "confirm") {
        // Self-confirm clears only the calling session's own post-compaction
        // hold (never adds, removes, or edits pins), so an external channel
        // turn woken after compaction can release its hold. Keeps the full
        // fail-closed reach gate (`resolveSubagentReach`): refuses sandboxed
        // or unspecified-sandbox callers, HTTP `/tools/invoke` (no runId),
        // hosted a2a chats, and remote-peer turns.
        if (
          resolveSubagentReach({
            sessionKey,
            sandboxed: caller.sandboxed,
            runId: caller.runId,
            senderIsOwner: caller.senderIsOwner,
          }) !== "descendants"
        ) {
          log.info("pins confirm refused", {
            evt: "pins-refused",
            caller: sessionKey,
            reason: "reach",
          });
          return jsonResult({ status: "forbidden", error: NOT_AVAILABLE });
        }
        const confirmed = await confirmPostCompactionHold({
          cfg: caller.config ?? loadConfig(),
          sessionKey,
          confirmedPins: params.confirmedPins,
        });
        return jsonResult(confirmed);
      }
      const refused = turnRefusal({ ...caller, sessionKey });
      if (refused) {
        log.info("pins refused", { evt: "pins-refused", caller: sessionKey, reason: refused.reason });
        return jsonResult({ status: "forbidden", error: refused.error });
      }
      const label = readPinTargetEntry(sessionKey)?.label;
      const ctx: PinContext = {
        cfg: caller.config ?? loadConfig(),
        sessionKey,
        self: true,
        pinnedBy: { sessionKey, ...(label ? { label } : {}) },
        ownerRuns: caller.senderIsOwner === true,
        now: Date.now(),
      };
      const { ok, message, ...answer } = await act(params, ctx);
      if (ok !== true) {
        const undone =
          params.action === "remove" ? " Nothing was removed." : params.action === "add" ? " Nothing was pinned." : "";
        return jsonResult({ status: "error", error: `${String(message)}${undone}` });
      }
      if (params.action !== "list") {
        log.info("pins changed", {
          evt: "pins-changed",
          session: sessionKey,
          action: params.action,
          id: typeof params.id === "string" ? params.id : undefined,
          kind: typeof params.kind === "string" ? params.kind : undefined,
        });
      }
      const result = jsonResult({ status: "ok", sessionKey, ...answer });
      // A pinned tool carries `tools_load`'s marker where the live attach and
      // pi read it, so it is callable in this turn.
      return Array.isArray(answer.addedToolNames) ? { ...result, addedToolNames: answer.addedToolNames } : result;
    },
  };
}

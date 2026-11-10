import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MAX_PINS } from "../../sessions/pinned-files.js";
import { MAX_PIN_TITLE_LENGTH, PIN_KINDS, type PinKind } from "../../sessions/session-pins.js";
import { defaultPinTargetDeps, type PinCaller, type PinTargetDeps, resolvePinTarget } from "../pins/pin-target.js";
import { addPin, listPins, type PinContext, removePin } from "../pins/pins-service.js";
import { readPinTargetEntry } from "../pins/pins-store.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { jsonResult } from "./common.js";

/**
 * `pins`: what stays with a session (operator, 2026-11-10). Deferred: loadable
 * by every active agent and in the `arc` toolset, never force-loaded. A thin
 * caller: who may pin where is `pins/pin-target.ts`, and everything a pin
 * does is `pins/pins-service.ts`.
 */

export const PINS_TOOL_NAME = "pins";

const log = createSubsystemLogger("agents/pins");

const DESCRIPTION =
  "Pin files, texts, skills and tools to your own session, or to a session below you, so they stay with it through every compaction. " +
  "action=add with kind and value: file (a path in the session's workspace) and text (the text itself, with an optional title) are given in full at the start of its next run and again after every compaction; skill (a skill name) is kept in the prompt, as skills_load with persistent keeps it; tool (a tool name or toolset id) is loaded, as tools_load loads it. " +
  "action=list shows every pin with its id, who pinned it and when, and the size of each file and text; with id, one pin, a text in full. action=remove takes an id from list. add and remove answer with the pins as they stand after. " +
  "Leave sessionKey and label out for your own session, or name a session below you. " +
  `Up to ${MAX_PINS} files and texts, at most 150 KB together; past 64 KB you are warned, because every pin is given again after each compaction. To change a pinned file, edit it.`;

const PinsInput = Type.Object(
  {
    action: stringEnum(["list", "add", "remove"] as const, {
      description: "list: every pin, or one by id. add: pin one thing. remove: unpin one, by id.",
    }),
    kind: optionalStringEnum(PIN_KINDS, { description: "add (required): file, text, skill or tool." }),
    value: Type.Optional(
      Type.String({
        minLength: 1,
        description: "add (required): a workspace path, the text, a skill name, or a tool name or toolset id.",
      }),
    ),
    title: Type.Optional(
      Type.String({ maxLength: MAX_PIN_TITLE_LENGTH, description: "add, kind text only: a few words naming it." }),
    ),
    id: Type.Optional(
      Type.String({ minLength: 1, description: "remove (required), or list: the pin's id from list." }),
    ),
    sessionKey: Type.Optional(
      Type.String({ minLength: 1, description: "A session below you, by key. Leave out for your own session." }),
    ),
    label: Type.Optional(
      Type.String({ minLength: 1, description: "A session below you, by label. Leave out for your own session." }),
    ),
  },
  { additionalProperties: false },
);

export type PinsToolContext = PinCaller & { config?: PlayerOneConfig };

async function act(params: Record<string, unknown>, ctx: PinContext): Promise<Record<string, unknown>> {
  const id = typeof params.id === "string" ? params.id.trim() : undefined;
  if (params.action === "list") {
    return { ...(await listPins(ctx, id)) };
  }
  if (params.action === "remove") {
    return id
      ? { ...(await removePin(ctx, id)) }
      : { ok: false, message: "remove needs id: the pin's id from pins(action=list)." };
  }
  const value = typeof params.value === "string" ? params.value : "";
  if (!PIN_KINDS.includes(params.kind as PinKind) || !value.trim()) {
    return { ok: false, message: "add needs kind (file, text, skill or tool) and value." };
  }
  if (params.title !== undefined && params.kind !== "text") {
    return { ok: false, message: "title is for kind text only." };
  }
  return {
    ...(await addPin(ctx, {
      kind: params.kind as PinKind,
      value: params.kind === "text" ? value : value.trim(),
      ...(typeof params.title === "string" ? { title: params.title } : {}),
    })),
  };
}

export function createPinsTool(caller: Partial<PinsToolContext>, deps?: Partial<PinTargetDeps>) {
  return {
    name: PINS_TOOL_NAME,
    label: "Pins",
    description: DESCRIPTION,
    parameters: PinsInput,
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const callerKey = caller.sessionKey?.trim();
      if (!callerKey) {
        return jsonResult({ status: "error", error: "This run has no session to pin for." });
      }
      const cfg = caller.config ?? loadConfig();
      const target = resolvePinTarget({
        cfg,
        caller: { ...caller, sessionKey: callerKey },
        sessionKey: typeof params.sessionKey === "string" ? params.sessionKey : undefined,
        label: typeof params.label === "string" ? params.label : undefined,
        deps: { ...defaultPinTargetDeps, canonicalKey: (key) => loadSessionEntry(key).canonicalKey, ...deps },
      });
      if (!target.ok) {
        log.info("pins refused", { evt: "pins-refused", caller: callerKey, reason: target.reason });
        return jsonResult({ status: target.status, error: target.error });
      }
      const callerLabel = readPinTargetEntry(callerKey)?.label;
      const ctx: PinContext = {
        cfg,
        sessionKey: target.key,
        self: target.self,
        pinnedBy: { sessionKey: callerKey, ...(callerLabel ? { label: callerLabel } : {}) },
        ownerRuns: target.self
          ? caller.senderIsOwner === true
          : readPinTargetEntry(target.key)?.ownerAuthority === true,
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
          caller: callerKey,
          session: target.key,
          self: target.self,
          action: params.action,
          id: typeof params.id === "string" ? params.id : undefined,
          kind: typeof params.kind === "string" ? params.kind : undefined,
        });
      }
      const result = jsonResult({ status: "ok", sessionKey: target.key, ...answer });
      // A tool pinned to the caller's own session carries `tools_load`'s marker
      // where the live attach and pi read it, so it is callable in this turn.
      return Array.isArray(answer.addedToolNames) ? { ...result, addedToolNames: answer.addedToolNames } : result;
    },
  };
}

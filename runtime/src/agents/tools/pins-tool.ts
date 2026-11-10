import { Type } from "@sinclair/typebox";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { MAX_PINS } from "../../sessions/pinned-files.js";
import {
  MAX_PIN_TITLE_LENGTH,
  PIN_KINDS,
  readSessionPins,
  readTextPin,
  type SessionPin,
} from "../../sessions/session-pins.js";
import { defaultPinTargetDeps, type PinCaller, type PinTargetDeps, resolvePinTarget } from "../pins/pin-target.js";
import { addDeliveredPins, addSkillPin, addToolPins, type PinContext, removePin } from "../pins/pins-apply.js";
import { listedPins, type PinSize, pinSizes } from "../pins/pins-list.js";
import { readPinTargetEntry } from "../pins/pins-store.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { jsonResult } from "./common.js";

/**
 * `pins`: what stays with a session (operator, 2026-11-10). Any session pins
 * files, texts, skills and tools to itself or to a session below it, and the
 * session keeps them through every compaction: files and texts given again in
 * full, skills in its prompt, tools in its tool list. Each pin says who made
 * it and when. Arc uses it; it is everyone's.
 *
 * Deferred: loadable by every active agent and in the `arc` toolset, never
 * force-loaded. Who may pin where is `pins/pin-target.ts`; what a pin does is
 * `pins/pins-apply.ts`.
 */

export const PINS_TOOL_NAME = "pins";

const log = createSubsystemLogger("agents/pins");

const DESCRIPTION =
  "Pin files, texts, skills and tools to your own session, or to a session below you, so they stay with it through every compaction. " +
  "action=add with kind and value: file (a path in the session's workspace) and text (the text itself, with an optional title) are given in full before the next model call and again after every compaction; skill (a skill name) is kept in the prompt, as skills_load with persistent keeps it; tool (a tool name or toolset id) is loaded, as tools_load loads it. " +
  "action=list shows every pin with its id, who pinned it and when, and the size of each file and text. action=remove takes an id from list. " +
  "Leave sessionKey and label out for your own session, or name a session below you. " +
  `Up to ${MAX_PINS} files and texts; past 64 KB together you are warned, because every pin is given again after each compaction. To change a pinned file, edit it.`;

const PinsInput = Type.Object(
  {
    action: stringEnum(["list", "add", "remove"] as const, {
      description: "list: every pin. add: pin one thing. remove: unpin one, by id.",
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
    id: Type.Optional(Type.String({ minLength: 1, description: "remove (required): the pin's id from list." })),
    sessionKey: Type.Optional(
      Type.String({ minLength: 1, description: "A session below you, by key. Leave out for your own session." }),
    ),
    label: Type.Optional(
      Type.String({ minLength: 1, description: "A session below you, by label. Leave out for your own session." }),
    ),
  },
  { additionalProperties: false },
);

/** The parameters each action takes besides its target. */
const ACTION_FIELDS: Record<string, readonly string[]> = {
  list: [],
  add: ["kind", "value", "title"],
  remove: ["id"],
};

function refusal(error: string, status: "error" | "forbidden" = "error") {
  return jsonResult({ status, error });
}

/** One pin as the caller reads it: who pinned it in its own terms, the time as ISO, a text's first lines. */
function pinForModel(pin: SessionPin, callerKey: string, size?: PinSize): Record<string, unknown> {
  const value = pin.kind === "text" && pin.value.length > 200 ? `${pin.value.slice(0, 200)}...` : pin.value;
  return {
    id: pin.id,
    kind: pin.kind,
    ...(pin.title ? { title: pin.title } : {}),
    value,
    ...(size?.bytes !== undefined ? { bytes: size.bytes } : {}),
    ...(size?.unreadable ? { unreadable: size.unreadable } : {}),
    pinnedBy: !pin.by ? "unknown" : pin.by.sessionKey === callerKey ? "you" : pin.by,
    pinnedAt: pin.at !== undefined ? new Date(pin.at).toISOString() : null,
  };
}

export type PinsToolContext = PinCaller & { agentId?: string; config?: PlayerOneConfig };

export function createPinsTool(caller: Partial<PinsToolContext>, deps?: Partial<PinTargetDeps>) {
  return {
    name: PINS_TOOL_NAME,
    label: "Pins",
    description: DESCRIPTION,
    parameters: PinsInput,
    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const callerKey = caller.sessionKey?.trim();
      if (!callerKey) {
        return refusal("This run has no session to pin for.");
      }
      const action = typeof params.action === "string" ? params.action : "";
      const fields = ACTION_FIELDS[action];
      if (!fields) {
        return refusal("action must be list, add or remove.");
      }
      const misplaced = ["kind", "value", "title", "id"].filter(
        (name) => params[name] !== undefined && !fields.includes(name),
      );
      if (misplaced.length > 0) {
        return refusal(`${action} does not take ${misplaced.join(", ")}.`);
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
        return refusal(target.error, target.status);
      }
      const callerLabel = readPinTargetEntry(callerKey)?.label;
      const ctx: PinContext = {
        cfg,
        sessionKey: target.key,
        pinnedBy: { sessionKey: callerKey, ...(callerLabel ? { label: callerLabel } : {}) },
        senderIsOwner: target.self && caller.senderIsOwner === true,
        now: Date.now(),
      };
      const answer = await act(action, params, ctx, target.self);
      if (answer.status === "ok") {
        log.info("pins changed", {
          evt: "pins",
          caller: callerKey,
          session: target.key,
          self: target.self,
          action,
          kind: typeof params.kind === "string" ? params.kind : undefined,
        });
      }
      // A tool pinned to the caller's own session carries `tools_load`'s marker
      // where the live attach and pi read it, so it is callable in this turn.
      const result = jsonResult(answer);
      return Array.isArray(answer.addedToolNames) ? { ...result, addedToolNames: answer.addedToolNames } : result;
    },
  };
}

/** Sizes, keyed by id, and the warning, for the files and texts on the target now. */
async function sizesNow(ctx: PinContext) {
  const entry = readPinTargetEntry(ctx.sessionKey);
  if (!entry) {
    return { byId: new Map<string, PinSize>(), total: 0 };
  }
  const { sizes, total, warning } = await pinSizes(ctx, entry, readSessionPins(entry));
  return { byId: new Map(sizes.map((size) => [size.id, size])), total, warning };
}

async function act(
  action: string,
  params: Record<string, unknown>,
  ctx: PinContext,
  self: boolean,
): Promise<Record<string, unknown>> {
  const callerKey = ctx.pinnedBy.sessionKey;
  const where = { sessionKey: ctx.sessionKey };
  if (action === "list") {
    const entry = readPinTargetEntry(ctx.sessionKey);
    if (!entry) {
      return { status: "error", error: "This session has no stored record yet, so it has no pins." };
    }
    const sizes = await sizesNow(ctx);
    const pins = listedPins(entry, readSessionPins(entry)).map((pin) =>
      pinForModel(pin, callerKey, sizes.byId.get(pin.id)),
    );
    return {
      status: "ok",
      ...where,
      pins,
      fileAndTextBytes: sizes.total,
      ...(sizes.warning ? { warning: sizes.warning } : {}),
    };
  }
  if (action === "remove") {
    if (typeof params.id !== "string" || !params.id.trim()) {
      return { status: "error", error: "remove needs id: the pin's id from pins(action=list)." };
    }
    const removed = await removePin(ctx, params.id.trim());
    if (!removed.ok) {
      return { status: "error", error: `${removed.message} Nothing was removed.` };
    }
    const { kind, value } = removed.removed;
    const note =
      kind === "tool"
        ? "The next run no longer has it; a run already going keeps it until it ends."
        : kind === "skill"
          ? "It leaves the prompt from the next turn."
          : "The next copy of the pinned files and notes leaves it out.";
    return { status: "ok", ...where, removed: { id: removed.removed.id, kind, value }, note };
  }
  const kind = params.kind;
  const value = typeof params.value === "string" ? params.value : "";
  if (!PIN_KINDS.includes(kind as SessionPin["kind"]) || !value) {
    return { status: "error", error: "add needs kind (file, text, skill or tool) and value." };
  }
  if (params.title !== undefined && kind !== "text") {
    return { status: "error", error: "title is for kind text only." };
  }
  if (kind === "tool") {
    const result = await addToolPins(ctx, [value.trim()]);
    const ok = result.attached.length > 0;
    return {
      status: ok ? "ok" : "error",
      ...where,
      attached: result.attached,
      ...(result.refused.length > 0 ? { refused: result.refused } : {}),
      // On its own session a live run attaches these now (`live-tool-attach.ts`).
      ...(self && result.added.length > 0 ? { addedToolNames: result.added } : {}),
      ...(ok
        ? { note: self ? "Callable now, and kept for every later run." : "Loaded for its next run, and kept." }
        : { error: "Nothing was pinned." }),
    };
  }
  if (kind === "skill") {
    const result = await addSkillPin(ctx, value.trim());
    if (!result.ok) {
      return { status: "error", error: `${result.message} Nothing was pinned.` };
    }
    return {
      status: "ok",
      ...where,
      pin: pinForModel(result.pin, callerKey),
      ...(result.alreadyPinned ? { alreadyPinned: true } : {}),
      note: self
        ? "In your prompt from your next turn; to read it now, use skills_load."
        : "In its prompt from its next turn.",
    };
  }
  let item: { kind: "file" | "text"; value: string; title?: string };
  if (kind === "text") {
    const read = readTextPin(value, params.title);
    if (!read.ok) {
      return { status: "error", error: read.message };
    }
    item = { kind, value: read.value, ...(read.title ? { title: read.title } : {}) };
  } else {
    item = { kind: "file", value: value.trim() };
  }
  const result = await addDeliveredPins(ctx, [item]);
  if (!result.ok) {
    return { status: "error", error: `${result.message} Nothing was pinned.` };
  }
  const pin = result.added[0] ?? result.existing[0];
  const sizes = await sizesNow(ctx);
  return {
    status: "ok",
    ...where,
    ...(pin ? { pin: pinForModel(pin, callerKey, sizes.byId.get(pin.id)) } : {}),
    ...(result.added.length === 0 ? { alreadyPinned: true } : {}),
    fileAndTextBytes: sizes.total,
    ...(sizes.warning ? { warning: sizes.warning } : {}),
    note: self
      ? "Given in full before your next run's first model call, and again after every compaction."
      : "Given in full before its next run's first model call, and again after every compaction.",
  };
}

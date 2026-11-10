/**
 * Give a session just created by `teammate` start what its creator handed it
 * (`sessions/session-hand-over.ts`): its files and texts, its skills and its
 * tools, each pinned through the `pins` paths (`pins/pins-apply.ts`) and
 * recorded as pinned by the creator. Called once the row exists and its
 * project is set, before its first turn runs, inside the start's own
 * rollback, so a refusal here leaves no session behind: a file that cannot be
 * read, or a tool that cannot be loaded for the new session's agent.
 *
 * So everything is in place before the session's first model call: skills in
 * its prompt, tools in its tool list, files and texts in the `pinned-files`
 * entry that call carries.
 */
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { HAND_OVER_LEFT_UNDONE, isEmptyHandOver, type SessionHandOver } from "../sessions/session-hand-over.js";
import { addDeliveredPins, addSkillPin, addToolPins, type PinContext } from "./pins/pins-apply.js";
import { readPinTargetEntry } from "./pins/pins-store.js";

const log = createSubsystemLogger("agents/session-hand-over");

export type ApplySessionHandOver = typeof applySessionHandOver;

export async function applySessionHandOver(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  handOver: SessionHandOver;
  /** The creating session: the pins are recorded as its. */
  pinnedBy: string;
  /** Which creation path is writing, for the log. */
  caller: string;
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const { handOver } = params;
  if (isEmptyHandOver(handOver)) {
    return { ok: true };
  }
  const label = readPinTargetEntry(params.pinnedBy)?.label;
  const ctx: PinContext = {
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    pinnedBy: { sessionKey: params.pinnedBy, ...(label ? { label } : {}) },
    // The new session's turns are started by its creator, not the operator,
    // so an owner-only tool is refused rather than loaded to answer not found.
    senderIsOwner: false,
    now: Date.now(),
  };
  const refuse = (message: string, reason: string) => {
    log.info("hand-over refused", {
      evt: "session-hand-over-refused",
      session: params.sessionKey,
      caller: params.caller,
      reason,
    });
    return { ok: false as const, message: `${message} ${HAND_OVER_LEFT_UNDONE}` };
  };
  const items = [
    ...(handOver.pinnedFiles ?? []).map((value) => ({ kind: "file" as const, value })),
    ...(handOver.pinnedText ?? []).map(({ text, title }) => ({
      kind: "text" as const,
      value: text,
      ...(title ? { title } : {}),
    })),
  ];
  if (items.length > 0) {
    const pinned = await addDeliveredPins(ctx, items);
    if (!pinned.ok) {
      return refuse(pinned.message, "files");
    }
  }
  for (const name of handOver.skills ?? []) {
    const pinned = await addSkillPin(ctx, name);
    if (!pinned.ok) {
      return refuse(pinned.message, "skills");
    }
  }
  if (handOver.tools) {
    const pinned = await addToolPins(ctx, handOver.tools);
    if (pinned.refused.length > 0) {
      const reasons = pinned.refused.map(({ name, reason }) => `${name} was not loaded: ${reason}`).join(" ");
      return refuse(`tools: ${reasons}`, "tools");
    }
  }
  log.info("hand-over saved", {
    evt: "session-hand-over",
    session: params.sessionKey,
    caller: params.caller,
    pins: items.length,
    skills: handOver.skills?.length ?? 0,
    tools: handOver.tools?.length ?? 0,
  });
  return { ok: true };
}

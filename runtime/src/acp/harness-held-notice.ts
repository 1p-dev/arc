/**
 * Who hears that a harness turn failed held (`acp/runtime/resume-held.ts`): the session whose message it was, and the
 * harness's own lead, each once (Frank, 25 Nov 2026: "we need the tool to fail and let you know if that happens"). The
 * harness's chat records the failure itself; a teammate's send was accepted long before the turn failed, so without
 * this its sender, and a lead that did not send it, would hear nothing.
 *
 * A restart's resume is left out: its relay already tells the lead (`agents/acp-spawn-parent-stream.ts`).
 */

import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveTurnSenderSession } from "../gateway/session-lifecycle-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { TeamChatRunContext } from "../sessions/team-chat.js";
import { isArcMcpMissingMessage } from "./runtime/arc-mcp-missing.js";
import { RESUME_HELD_LEAD } from "./runtime/resume-held.js";

const log = createSubsystemLogger("acp");

export type HeldHarnessTurn = {
  sessionKey: string;
  runId: string;
  entry: SessionEntry | undefined;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  systemEntryTypes?: readonly string[];
  message: string;
};

/** Pure. The sessions to tell, in order (the sender, then the lead), each once and never the harness itself. */
export function heldHarnessTurnAudience(turn: HeldHarnessTurn): string[] {
  const held = turn.message.startsWith(RESUME_HELD_LEAD);
  const mcpMissing = isArcMcpMissingMessage(turn.message);
  if (
    (!held && !mcpMissing) ||
    turn.systemEntryTypes?.includes("gateway-restart") ||
    (mcpMissing && turn.inputProvenance?.sourceTool === "sessions_spawn")
  ) {
    return [];
  }
  const sender = resolveTurnSenderSession({
    ...(turn.teamChat ? { teamChat: turn.teamChat } : {}),
    ...(turn.inputProvenance ? { inputProvenance: turn.inputProvenance } : {}),
  });
  const lead = typeof turn.entry?.spawnedBy === "string" ? turn.entry.spawnedBy.trim() : "";
  const self = turn.sessionKey.trim().toLowerCase();
  const seen = new Set<string>();
  return [sender, lead].filter((key): key is string => {
    const slot = key?.trim().toLowerCase();
    if (!slot || slot === self || seen.has(slot)) {
      return false;
    }
    seen.add(slot);
    return true;
  });
}

export async function tellOfHeldHarnessTurn(
  turn: HeldHarnessTurn,
  deps: { deliver?: typeof deliverSystemSessionInput } = {},
): Promise<number> {
  const deliver = deps.deliver ?? deliverSystemSessionInput;
  const name = turn.entry?.label?.trim() || turn.sessionKey;
  let told = 0;
  for (const target of heldHarnessTurnAudience(turn)) {
    try {
      await deliver({
        sessionKey: target,
        idempotencyKey: `harness-held:${turn.runId}:${target}`,
        input: {
          kind: "system",
          type: "acp-progress",
          text: `${name} did not get the message: ${turn.message}`,
          data: { event: "error", childSessionKey: turn.sessionKey },
        },
      });
      told += 1;
    } catch (error) {
      log.warn(
        `evt=harness-held-notice-failed session=${turn.sessionKey} to=${target} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
  return told;
}

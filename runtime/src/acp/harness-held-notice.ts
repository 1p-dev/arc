/**
 * Who hears that a harness turn failed held (`acp/runtime/resume-held.ts`): the session whose message it was, and the
 * harness's own lead, each once (Frank, 25 Nov 2026: "we need the tool to fail and let you know if that happens"). The
 * harness's chat records the failure itself; a teammate's send was accepted long before the turn failed, so without
 * this its sender, and a lead that did not send it, would hear nothing.
 *
 * A sender hears of each message of its own. A lead that did not send the input hears that the harness is held once per
 * window (`held-notice-window.ts`), however many inputs were waiting for it.
 *
 * A restart's resume is left out: its relay already tells the lead (`agents/acp-spawn-parent-stream.ts`).
 */

import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveTurnSenderSession } from "../gateway/session-lifecycle-state.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { cleanTagLabel } from "../sessions/session-label.js";
import { leadKeyOf } from "../sessions/session-lineage.js";
import type { TeamChatRunContext } from "../sessions/team-chat.js";
import { harnessNoticeStamp } from "./harness-notice-stamp.js";
import {
  forgetHeldNotices,
  heldNoticeIsRecent,
  openHeldNoticeWindow,
  resetHeldNoticeWindows,
} from "./held-notice-window.js";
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

/** Pure. The session whose own message this turn was, when another session sent it. */
function senderOf(turn: Pick<HeldHarnessTurn, "teamChat" | "inputProvenance">): string | undefined {
  return resolveTurnSenderSession({
    ...(turn.teamChat ? { teamChat: turn.teamChat } : {}),
    ...(turn.inputProvenance ? { inputProvenance: turn.inputProvenance } : {}),
  });
}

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
  const sender = senderOf(turn);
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

/** What a lead that did not send the message is told besides: the notices it will not get. */
const LEAD_NOTICE_REST =
  " Anything else sent to it may fail the same way; while it does, you hear of it again after ten minutes at the earliest.";

export async function tellOfHeldHarnessTurn(
  turn: HeldHarnessTurn,
  deps: { deliver?: typeof deliverSystemSessionInput; now?: () => number } = {},
): Promise<number> {
  const deliver = deps.deliver ?? deliverSystemSessionInput;
  const now = (deps.now ?? Date.now)();
  const name = cleanTagLabel(turn.entry?.label) || turn.sessionKey;
  const held = turn.message.startsWith(RESUME_HELD_LEAD);
  const text = held
    ? `${name} did not get the message: its harness session is held because it could not be resumed. Nothing was started fresh and its session is kept. Check its chat (${turn.sessionKey}) for the error.`
    : `${name} did not get the message: Arc's MCP did not attach to its harness session. Check its chat (${turn.sessionKey}) for details.`;
  const senderSlot = slot(senderOf(turn) ?? "");
  let told = 0;
  for (const target of heldHarnessTurnAudience(turn)) {
    const notice = { harness: turn.sessionKey, target, reason: held ? "held" : "mcp-missing" };
    const ownMessage = slot(target) === senderSlot;
    if (!ownMessage && heldNoticeIsRecent(notice, now)) {
      log.info(`evt=harness-held-notice-recent session=${turn.sessionKey} runId=${turn.runId} to=${target}`);
      continue;
    }
    const closeWindow = openHeldNoticeWindow(notice, now);
    try {
      const stamp = harnessNoticeStamp({
        childSessionKey: turn.sessionKey,
        targetSessionKey: target,
        runId: turn.runId,
      });
      await deliver({
        sessionKey: target,
        idempotencyKey: `harness-held:${turn.runId}:${target}`,
        input: {
          kind: "system",
          type: "acp-progress",
          ...stamp,
          text: ownMessage ? text : `${text}${LEAD_NOTICE_REST}`,
          data: { event: "error", childSessionKey: turn.sessionKey },
        },
      });
      told += 1;
    } catch (error) {
      closeWindow();
      log.warn(
        `evt=harness-held-notice-failed session=${turn.sessionKey} to=${target} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
  return told;
}

/**
 * A harness turn on another session's message that ended with nothing to read: no thinking, text or step. The
 * harness's own chat ends it quietly, since team-chat etiquette asks for silence when no reply is needed, but
 * a wedged harness ends every turn that way, and each sender held an "accepted" receipt while nothing ran (Kimi on mai,
 * 17 Dec 2026: about ten sends over seven hours). So the sender is told, at most once per window per harness and
 * sender, and after `EMPTY_TURN_STREAK` empty turns in a row the harness's lead is told once that it may be stuck.
 */
export type EmptyHarnessTurn = {
  sessionKey: string;
  runId: string;
  entry: SessionEntry | undefined;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  stopReason?: string;
  durationMs?: number;
};

/** One notice per harness and sender in this window; empty turns inside it are counted into the next notice. */
export const EMPTY_TURN_NOTICE_WINDOW_MS = 10 * 60_000;
/** Empty turns in a row, from any senders, after which the harness's lead hears it may be stuck. */
export const EMPTY_TURN_STREAK = 3;
/** How long a count of empty turns (a sender's not yet named, a harness's streak) is kept after its last one. */
const EMPTY_TURN_COUNT_KEPT_MS = 24 * 60 * 60_000;

type SenderWindow = { noticeAt: number; since: number };
type Streak = { count: number; leadTold: boolean; at: number };

/** In memory: a restart starts every window and streak again, which at worst tells one sender or lead once more. */
const senderWindows = new Map<string, SenderWindow>();
const streaks = new Map<string, Streak>();

function slot(key: string): string {
  return key.trim().toLowerCase();
}

/** A turn of the harness left something to read: it is neither stuck nor held, so its counts start again. */
export function noteHarnessTurnOutput(sessionKey: string): void {
  streaks.delete(slot(sessionKey));
  forgetHeldNotices(sessionKey);
}

/** Test seam: forget every window and streak. */
export function resetEmptyHarnessTurnState(): void {
  resetHeldNoticeWindows();
  senderWindows.clear();
  streaks.clear();
}

function senderNoticeText(name: string, since: number): string {
  const more = since === 1 ? " and 1 more message since" : since > 1 ? ` and ${since} more messages since` : "";
  return (
    `${name} ended its turn on your message${more} without replying, thinking or running any step; ` +
    "it may not have acted on it. Check on it or send again."
  );
}

export async function tellOfEmptyHarnessTurn(
  turn: EmptyHarnessTurn,
  deps: { deliver?: typeof deliverSystemSessionInput; now?: () => number } = {},
): Promise<string[]> {
  const deliver = deps.deliver ?? deliverSystemSessionInput;
  const now = (deps.now ?? Date.now)();
  const name = cleanTagLabel(turn.entry?.label) || turn.sessionKey;
  const self = slot(turn.sessionKey);
  const sender = senderOf(turn);
  // Both maps are swept on every empty turn: a harness whose last turn was empty and that never runs again (stopped,
  // closed, deleted) leaves its streak behind, so each kind of count is kept only up to a day after its last turn.
  for (const [key, streak] of streaks) {
    if (now - streak.at >= EMPTY_TURN_COUNT_KEPT_MS) {
      streaks.delete(key);
    }
  }
  const streak = streaks.get(self) ?? { count: 0, leadTold: false, at: now };
  streak.count += 1;
  streak.at = now;
  streaks.set(self, streak);
  log.info(
    `evt=harness-turn-empty session=${turn.sessionKey} runId=${turn.runId} ` +
      `stopReason=${turn.stopReason ?? "none"} ms=${turn.durationMs ?? "unknown"} streak=${streak.count}`,
  );

  // A closed window with nothing counted holds nothing for a later notice; one with a count is kept for the next
  // notice to name.
  for (const [key, window] of senderWindows) {
    const age = now - window.noticeAt;
    if ((age >= EMPTY_TURN_NOTICE_WINDOW_MS && window.since === 0) || age >= EMPTY_TURN_COUNT_KEPT_MS) {
      senderWindows.delete(key);
    }
  }

  const notices: Array<{ target: string; key: string; text: string }> = [];
  if (sender && slot(sender) !== self) {
    const windowKey = `${self}\n${slot(sender)}`;
    const window = senderWindows.get(windowKey);
    if (window && now - window.noticeAt < EMPTY_TURN_NOTICE_WINDOW_MS) {
      window.since += 1;
    } else {
      const since = window?.since ?? 0;
      senderWindows.set(windowKey, { noticeAt: now, since: 0 });
      notices.push({
        target: sender,
        key: `harness-empty:${turn.runId}:${sender}`,
        text: senderNoticeText(name, since),
      });
    }
  }
  const lead = leadKeyOf(turn.entry);
  if (streak.count >= EMPTY_TURN_STREAK && !streak.leadTold && lead && slot(lead) !== self) {
    streak.leadTold = true;
    notices.push({
      target: lead,
      key: `harness-stuck:${turn.runId}:${lead}`,
      text: `${name} has ended its last ${streak.count} turns without a word; it may be stuck. Check it or restart it.`,
    });
    // A lead that sent this message hears the one notice that says more, not two wakes for one turn.
    const leadSlot = slot(lead);
    const senderNotice = notices.findIndex(
      (notice) => notice.key.startsWith("harness-empty:") && slot(notice.target) === leadSlot,
    );
    if (senderNotice !== -1) {
      notices.splice(senderNotice, 1);
    }
  }

  const told: string[] = [];
  for (const notice of notices) {
    try {
      const stamp = harnessNoticeStamp({
        childSessionKey: turn.sessionKey,
        targetSessionKey: notice.target,
        runId: turn.runId,
      });
      await deliver({
        sessionKey: notice.target,
        idempotencyKey: notice.key,
        input: {
          kind: "system",
          type: "acp-progress",
          ...stamp,
          text: notice.text,
          data: { event: "error", childSessionKey: turn.sessionKey },
        },
      });
      told.push(notice.target);
    } catch (error) {
      log.warn(
        `evt=harness-empty-notice-failed session=${turn.sessionKey} to=${notice.target} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
  return told;
}

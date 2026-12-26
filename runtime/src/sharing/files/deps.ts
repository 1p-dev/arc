/**
 * The effects the files-and-wake flows reach, in one place: entries into a
 * chat, a typed system turn, the share door, the bell, the `shares.changed`
 * event and the active-run check. Production uses the real ones; a test hands
 * in fakes with `setShareFilesDepsForTests` instead of mocking imports
 * (code-shape, "Decide purely, act at the edges").
 */

import { isHarnessSession } from "../../agents/harness-permissions/index.js";
import { isEmbeddedPiRunActive } from "../../agents/pi-embedded-runner/runs.js";
import {
  deliverPassiveSystemEntry,
  type PassiveEntryStamp,
  refuseSteer,
} from "../../agents/session-input/passive-entry.js";
import { deliverSystemSessionInput } from "../../agents/session-input/system-delivery.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../../agents/session-input/types.js";
import { isSessionTurnLaneBusy } from "../../agents/steering.js";
import { askOperator, cancelOperatorRequestByDedupeKey } from "../../channels/operator/registry.js";
import { loadConfig } from "../../config/config.js";
import { deliverAttributedPeerSessionInput } from "../../gateway/session-input-runtime.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { AppendSystemEntryParams } from "../../gateway/system-entry.js";
import { isShareChatPaused } from "../chat-paused.js";
import { emitSharesChanged } from "../events.js";
import { memberJoinsRunningTurn, reserveShareJoin } from "./running-turn.js";

export type ShareFilesDeps = {
  /**
   * Every entry into a chat, never a turn: steered into a running turn when
   * `mayInject` agrees, else appended. There is no plain lane append here: an
   * entry written from a tool's own turn or from a member's route would wait
   * behind the running turn.
   */
  deliverPassive: (
    params: AppendSystemEntryParams & { idempotencyKey: string },
    mayInject: () => Promise<boolean>,
    /** Whose words the entry carries, when not this installation's, and who is told once it is in the chat. */
    stamp?: PassiveEntryStamp,
  ) => Promise<"steered" | "appended" | "skipped">;
  /** Whether a member's input would join the chat's running turn now. */
  joinsRunningTurn: (sessionKey: string, senderKey: string) => boolean;
  /** Count one more input from a member into the running turn; false when it does not join it. */
  reserveJoin: (sessionKey: string, senderKey: string) => Promise<boolean>;
  /** A typed system turn (Wake now, the join wake). */
  deliverSystemTurn: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
  /** A member's Always wake, through core's share door. */
  deliverShareDoor: (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;
  ask: typeof askOperator;
  cancelBell: typeof cancelOperatorRequestByDedupeKey;
  emitChanged: (params: { shareId?: string; sessionKey?: string }) => void;
  isRunActive: (sessionKey: string) => boolean;
  /** A trashed share chat starts nothing (finding 25). */
  isChatPaused: (sessionKey: string) => boolean;
  /** A chat on a coding harness, where a share starts no turn. A read of its row that throws counts as one. */
  isHarnessChat: (sessionKey: string) => boolean;
  now: () => number;
};

function sessionIdOf(sessionKey: string): string | null {
  try {
    return loadSessionEntry(sessionKey).entry?.sessionId ?? null;
  } catch {
    return null;
  }
}

function runActive(sessionKey: string): boolean {
  const sessionId = sessionIdOf(sessionKey);
  return sessionId !== null && isEmbeddedPiRunActive(sessionId);
}

/** Whether a write into the chat would wait behind a turn: one that runs, waits between two tries or is queued. */
function turnGoing(sessionKey: string): boolean {
  const sessionId = sessionIdOf(sessionKey);
  return sessionId !== null && isSessionTurnLaneBusy(sessionId, sessionKey);
}

function harnessChat(sessionKey: string): boolean {
  try {
    return isHarnessSession(loadConfig(), sessionKey);
  } catch {
    return true;
  }
}

const REAL: ShareFilesDeps = {
  deliverPassive: async (params, mayInject, stamp) => {
    // The injection budget is asked only when the chat has a turn going. A "no", which a turn that takes nothing
    // now gives too, appends behind that turn, and the caller does not wait for it; in an idle chat the write is
    // awaited.
    if (!turnGoing(params.sessionKey)) {
      return await deliverPassiveSystemEntry(params, { steer: () => false }, stamp);
    }
    return await deliverPassiveSystemEntry(params, (await mayInject()) ? {} : { steer: refuseSteer }, stamp);
  },
  joinsRunningTurn: (sessionKey, senderKey) => memberJoinsRunningTurn({ sessionKey, senderKey, now: current.now() }),
  reserveJoin: (sessionKey, senderKey) => reserveShareJoin({ sessionKey, senderKey, now: current.now() }),
  deliverSystemTurn: (params) => deliverSystemSessionInput(params),
  deliverShareDoor: (params) => deliverAttributedPeerSessionInput(params, "share"),
  ask: askOperator,
  cancelBell: cancelOperatorRequestByDedupeKey,
  emitChanged: (params) => emitSharesChanged(params),
  isRunActive: runActive,
  isChatPaused: isShareChatPaused,
  isHarnessChat: harnessChat,
  now: () => Date.now(),
};

let current: ShareFilesDeps = REAL;

export function shareFilesDeps(): ShareFilesDeps {
  return current;
}

export function setShareFilesDepsForTests(overrides: Partial<ShareFilesDeps> | null): void {
  current = overrides ? { ...REAL, ...overrides } : REAL;
}

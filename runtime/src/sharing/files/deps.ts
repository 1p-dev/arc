/**
 * The effects the files-and-wake flows reach, in one place: entries into a
 * chat, a typed system turn, the share door, the bell, the `shares.changed`
 * event and the active-run check. Production uses the real ones; a test hands
 * in fakes with `setShareFilesDepsForTests` instead of mocking imports
 * (code-shape, "Decide purely, act at the edges").
 */

import { isEmbeddedPiRunActive } from "../../agents/pi-embedded-runner/runs.js";
import { deliverPassiveSystemEntry } from "../../agents/session-input/passive-entry.js";
import { deliverSystemSessionInput } from "../../agents/session-input/system-delivery.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "../../agents/session-input/types.js";
import { askOperator, cancelOperatorRequestByDedupeKey } from "../../channels/operator/registry.js";
import { deliverAttributedPeerSessionInput } from "../../gateway/session-input-runtime.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { AppendSystemEntryParams } from "../../gateway/system-entry.js";
import { isShareChatPaused } from "../chat-paused.js";
import { emitSharesChanged } from "../events.js";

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
  ) => Promise<"steered" | "appended" | "skipped">;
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

const REAL: ShareFilesDeps = {
  deliverPassive: async (params, mayInject) => {
    // The injection budget is asked only when a turn is running to steer into (finding 9); a "no" appends.
    const allowed = runActive(params.sessionKey) ? await mayInject() : false;
    return await deliverPassiveSystemEntry(params, allowed ? {} : { steer: () => false });
  },
  deliverSystemTurn: (params) => deliverSystemSessionInput(params),
  deliverShareDoor: (params) => deliverAttributedPeerSessionInput(params, "share"),
  ask: askOperator,
  cancelBell: cancelOperatorRequestByDedupeKey,
  emitChanged: (params) => emitSharesChanged(params),
  isRunActive: runActive,
  isChatPaused: isShareChatPaused,
  now: () => Date.now(),
};

let current: ShareFilesDeps = REAL;

export function shareFilesDeps(): ShareFilesDeps {
  return current;
}

export function setShareFilesDepsForTests(overrides: Partial<ShareFilesDeps> | null): void {
  current = overrides ? { ...REAL, ...overrides } : REAL;
}

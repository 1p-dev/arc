/**
 * Presence, per share (findings 8 and 24).
 *
 * Out: a run that touched share X (a `share` tool call for it, words or an
 * entry of it steered in, a wake for it) tells X's roster `running` on the
 * first touch and `idle` when the run ends; a run that touched no share tells
 * nobody, and a share with "show when I am working" off is never told.
 * Debounced per share, so a run that flaps sends one note per state.
 *
 * In: a member's presence notes are coalesced to the newest per sender over
 * five seconds before any write or broadcast, so a flood of flips is one row
 * write and one `shares.changed`.
 */

import { onAgentEvent } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { announceToMembers } from "./client.js";
import { emitSharesChanged } from "./events.js";
import { listShareRoster, setRosterPresence } from "./store-roster.js";
import { getShareByLocalId } from "./store.js";
import { SHARE_PRESENCE_COALESCE_MS, SHARE_WIRE_VERSION } from "./types.js";

const log = createSubsystemLogger("sharing");

export type PresenceDeps = {
  now: () => number;
  setTimer: (run: () => void, ms: number) => { cancel: () => void };
  send: (shareLocalId: string, turn: "running" | "idle", at: number) => Promise<void>;
  write: (shareLocalId: string, participantId: string, turn: "running" | "idle", at: number) => Promise<void>;
};

async function sendPresence(shareLocalId: string, turn: "running" | "idle", at: number): Promise<void> {
  const share = getShareByLocalId(shareLocalId);
  if (!share || share.kind !== "files" || share.state !== "active" || !share.showPresence) {
    return;
  }
  await announceToMembers({
    share,
    members: listShareRoster(share.localId),
    body: { v: SHARE_WIRE_VERSION, kind: "presence", turn, at, rosterNumber: share.rosterNumber },
  });
}

async function writePresence(shareLocalId: string, participantId: string, turn: "running" | "idle", at: number) {
  await setRosterPresence(shareLocalId, participantId, turn, at);
  const share = getShareByLocalId(shareLocalId);
  emitSharesChanged({ shareId: share?.shareId, sessionKey: share?.localSessionKey });
}

const DEFAULT_DEPS: PresenceDeps = {
  now: Date.now,
  setTimer: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  },
  send: sendPresence,
  write: writePresence,
};

let deps: PresenceDeps = DEFAULT_DEPS;

/** Test-only: swap the clock, the timer and the effects. */
export function setPresenceDepsForTests(next: Partial<PresenceDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
  touchedByRun.clear();
  activeRunBySession.clear();
  pendingIn.clear();
  pendingOut.clear();
}

// ---- out ------------------------------------------------------------------

const touchedByRun = new Map<string, Set<string>>();
const pendingOut = new Map<string, { turn: "running" | "idle"; timer: { cancel: () => void } | null; sent?: string }>();

function scheduleOut(shareLocalId: string, turn: "running" | "idle"): void {
  const entry = pendingOut.get(shareLocalId) ?? { turn, timer: null };
  entry.turn = turn;
  if (!entry.timer) {
    const fire = () => {
      entry.timer = null;
      if (entry.sent === entry.turn) {
        return;
      }
      entry.sent = entry.turn;
      void deps.send(shareLocalId, entry.turn, deps.now()).catch((error: unknown) => {
        log.info(`evt=share-presence-send-failed: ${String(error)}`);
      });
    };
    if (entry.sent === undefined && turn === "running") {
      fire();
    } else {
      entry.timer = deps.setTimer(fire, SHARE_PRESENCE_COALESCE_MS);
    }
  }
  pendingOut.set(shareLocalId, entry);
}

const activeRunBySession = new Map<string, string>();

/**
 * A run touched a share: its roster hears `running` once (files-and-wake calls
 * this from the tool with the chat's key; the words and the wakes do too). A
 * touch outside any run sends nothing.
 */
export function noteShareTouched(params: { runId?: string; sessionKey?: string; shareLocalId: string }): void {
  const runId = params.runId ?? (params.sessionKey ? activeRunBySession.get(params.sessionKey) : undefined);
  if (!runId) {
    return;
  }
  let touched = touchedByRun.get(runId);
  if (!touched) {
    touched = new Set();
    touchedByRun.set(runId, touched);
  }
  if (touched.has(params.shareLocalId)) {
    return;
  }
  touched.add(params.shareLocalId);
  scheduleOut(params.shareLocalId, "running");
}

/** A run ended: every share it touched hears `idle`. */
export function noteShareRunEnded(runId: string): void {
  const touched = touchedByRun.get(runId);
  touchedByRun.delete(runId);
  for (const shareLocalId of touched ?? []) {
    scheduleOut(shareLocalId, "idle");
  }
}

/** Listen to run ends; the touches come from the share tool, the words and the wakes. */
export function startSharePresence(): () => void {
  return onAgentEvent((event) => {
    if (event.stream !== "lifecycle") {
      return;
    }
    if (event.data.phase === "start" && event.sessionKey) {
      activeRunBySession.set(event.sessionKey, event.runId);
    }
    if (event.data.phase === "end" || event.data.phase === "error") {
      if (event.sessionKey && activeRunBySession.get(event.sessionKey) === event.runId) {
        activeRunBySession.delete(event.sessionKey);
      }
      noteShareRunEnded(event.runId);
    }
  });
}

// ---- in -------------------------------------------------------------------

const pendingIn = new Map<string, { turn: "running" | "idle"; at: number; timer: { cancel: () => void } }>();

/**
 * A member's presence note, coalesced to the latest arrival per sender over
 * five seconds. `at` is the receiver's clock (the member route's), so the
 * latest arrival is the newest note and no sender-chosen instant wins the window.
 */
export function receiveSharePresence(params: {
  shareLocalId: string;
  participantId: string;
  turn: "running" | "idle";
  at: number;
}): void {
  const key = `${params.shareLocalId}\u0000${params.participantId}`;
  const held = pendingIn.get(key);
  if (held) {
    held.turn = params.turn;
    held.at = params.at;
    return;
  }
  const entry = {
    turn: params.turn,
    at: params.at,
    timer: deps.setTimer(() => {
      pendingIn.delete(key);
      void deps.write(params.shareLocalId, params.participantId, entry.turn, entry.at).catch((error: unknown) => {
        log.info(`evt=share-presence-write-failed: ${String(error)}`);
      });
    }, SHARE_PRESENCE_COALESCE_MS),
  };
  pendingIn.set(key, entry);
}

/**
 * What a share member sends joins a turn that is already running, whatever that turn's origin or tools: the steer
 * gate reads sharing's own mark (`shareMember`, `pi-embedded-runner/runs.ts`). Every other outside source is refused
 * as before, and nothing in a message or an entry stands in for the mark.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { shareMemberProvenance } from "../sharing/labels.js";
import { createEmbeddedRunQueueHandle } from "./pi-embedded-runner/run/queue-handle.js";
import {
  __testing,
  type EmbeddedRunSteeringClosure,
  getActiveEmbeddedTurnId,
  getEmbeddedSteerOutlook,
  setActiveEmbeddedRun,
} from "./pi-embedded-runner/runs.js";
import { __testingPendingSteers } from "./steering-pending.js";
import { steerIntoActiveRun, steerSystemEntryIntoActiveRun } from "./steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

type RunHandle = Parameters<typeof setActiveEmbeddedRun>[1];

const SID = "sid-share";
const CHAT = "agent:main:dashboard:share-chat";
const RUN = "run-share";
const MEMBER = shareMemberProvenance("11111111-1111-4111-8111-111111111111", {
  participantId: "22222222-2222-4222-8222-222222222222",
  profile: { displayName: "Jake", installation: "Horizon" },
  agent: { name: "Counsel" },
});

afterEach(() => {
  __testing.resetActiveEmbeddedRuns();
  __testingPendingSteers.reset();
  resetRunTurnOriginsForTest();
});

function turnRuns(origin: MessageOrigin | undefined, extra: Partial<RunHandle> = {}): unknown[] {
  const joined: unknown[] = [];
  setActiveEmbeddedRun(
    SID,
    {
      queueMessage: async () => {},
      steerCustom: (message) => {
        joined.push(message);
        return { role: "custom", ...message };
      },
      steerMessage: (message) => {
        joined.push(message);
        return message;
      },
      isStreaming: () => true,
      isCompacting: () => false,
      abort: () => {},
      ownerTurn: true,
      runId: RUN,
      ...extra,
    },
    CHAT,
    "main",
  );
  holdRunTurnOrigin(RUN, { ...(origin ? { origin } : {}), passedOn: false }, CHAT);
  return joined;
}

function words(shareMember: boolean) {
  return steerIntoActiveRun(SID, "The new draft is ready.", {
    source: "remote_peer",
    sessionKey: CHAT,
    inputProvenance: MEMBER,
    ...(shareMember ? { shareMember: true as const } : {}),
  });
}

function entry(type: "share-notice" | "share-announcement", shareMember: boolean) {
  return steerSystemEntryIntoActiveRun(
    SID,
    { type, text: "From a share.", data: { shareId: "11111111-1111-4111-8111-111111111111" }, idempotencyKey: type },
    { sessionKey: CHAT, messageOrigin: "remote", ...(shareMember ? { shareMember: true as const } : {}) },
  );
}

// Turns that hold the owner's tools: the operator's own, and four whose origin is not the operator's.
const OWNER_TURNS: ReadonlyArray<[string, MessageOrigin | undefined]> = [
  ["the operator's own turn", "operator"],
  ["a call confirmed by PIN", "phone"],
  ["a chat woken by outside input", "hook"],
  ["an API call with the shared token", "api"],
  ["a channel that cannot prove who writes", "contact"],
  ["a turn whose origin nothing recorded", undefined],
];

describe.each(OWNER_TURNS)("a share member's input beside %s", (_name, origin) => {
  it("joins as words, as a share notice and as a file note", () => {
    const joined = turnRuns(origin);
    expect([words(true), entry("share-notice", true), entry("share-announcement", true)]).toEqual([true, true, true]);
    expect(joined).toHaveLength(3);
    // Named as a foreign agent, never as the operator.
    expect(JSON.stringify(joined[0])).toContain('[remote agent \\"Counsel (Jake, Horizon)\\"]');
  });

  it("is refused without sharing's mark: a share id, a share channel or an entry type does not stand in for it", () => {
    const joined = turnRuns(origin);
    expect([words(false), entry("share-notice", false), entry("share-announcement", false)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(joined).toEqual([]);
  });
});

describe("a queue cap on somebody else's message", () => {
  const INPUTS: ReadonlyArray<[string, (shareMember: boolean) => boolean]> = [
    ["words", words],
    ["a share notice", (shareMember) => entry("share-notice", shareMember)],
    ["a file note", (shareMember) => entry("share-announcement", shareMember)],
  ];

  it.each(INPUTS)("takes nothing a share member sent back out of the turn (%s)", (_name, send) => {
    for (const shareMember of [true, false]) {
      const unsteer = vi.fn(() => "withdrawn" as const);
      turnRuns("contact", { ownerTurn: false, unsteer });
      expect(send(shareMember)).toBe(true);
      const capped = steerIntoActiveRun(SID, "one more thing", {
        source: "user",
        sessionKey: CHAT,
        inputProvenance: { kind: "external_user", origin: "contact" },
        queuePolicy: { cap: 1, dropPolicy: "old", exemptFromCap: false },
      });
      expect(capped).toBe(true);
      expect(unsteer).toHaveBeenCalledTimes(shareMember ? 0 : 1);
      __testing.resetActiveEmbeddedRuns();
      __testingPendingSteers.reset();
      resetRunTurnOriginsForTest();
    }
  });
});

describe("what the mark does not open", () => {
  const closures: EmbeddedRunSteeringClosure[] = ["owner-turn", "scheduled-task", "passive-system-entry", "compaction"];

  it.each(closures)("a run closed to every message (%s)", (closedToSteering) => {
    const joined = turnRuns("operator", { closedToSteering });
    expect([words(true), entry("share-announcement", true)]).toEqual([false, false]);
    expect(joined).toEqual([]);
  });

  it("a run that is not streaming, or is compacting", () => {
    turnRuns("operator", { isStreaming: () => false });
    expect(words(true)).toBe(false);
    turnRuns("operator", { isCompacting: () => true });
    expect(words(true)).toBe(false);
  });

  it("a chat with no run of this runtime's own, such as a coding harness's", () => {
    expect([words(true), entry("share-notice", true)]).toEqual([false, false]);
  });

  it.each(["user", "inter_session"] as const)("a message from another door that carries it (%s)", (source) => {
    // Without the owner's tools, so that only the mark could let it in.
    const joined = turnRuns("operator", { ownerTurn: false });
    const steered = steerIntoActiveRun(SID, "one more thing", {
      source,
      sessionKey: CHAT,
      inputProvenance: { kind: "external_user", origin: "contact" },
      shareMember: true,
    });
    expect(steered).toBe(false);
    expect(joined).toEqual([]);
  });
});

describe("the read-only outlook and the turn a limit counts under", () => {
  it("answers as the gate does, with the mark and without it", () => {
    turnRuns("operator");
    expect(getEmbeddedSteerOutlook(SID, { outsideMessage: true, shareMember: true })).toEqual({
      state: "joins_running_turn",
    });
    expect(getEmbeddedSteerOutlook(SID, { outsideMessage: true })).toMatchObject({ state: "queued" });
  });

  it("names the turn by its start id, and by its run id only when it has none", () => {
    turnRuns("operator", { turnStartId: "turn-1" });
    expect(getActiveEmbeddedTurnId(SID)).toBe("turn-1");
    turnRuns("operator");
    expect(getActiveEmbeddedTurnId(SID)).toBe(RUN);
    __testing.resetActiveEmbeddedRuns();
    expect(getActiveEmbeddedTurnId(SID)).toBeUndefined();
    const handle = createEmbeddedRunQueueHandle({
      session: {} as never,
      isCompacting: () => false,
      abort: () => {},
      origin: {},
      runAbortSignal: new AbortController().signal,
      runId: RUN,
      turnStartId: "turn-2",
    });
    setActiveEmbeddedRun(SID, handle, CHAT, "main");
    expect(getActiveEmbeddedTurnId(SID)).toBe("turn-2");
  });
});

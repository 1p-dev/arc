import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTurnBudgetForTests, setTurnBackgroundHold } from "../../process/turn-budget.js";
import {
  __testing as runsTesting,
  setActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
} from "../pi-embedded-runner/runs.js";
import { holdRunTurnOrigin } from "../turn-origin.js";

const hoisted = vi.hoisted(() => ({
  isGatewayDraining: vi.fn(() => false),
  hasQueuedOperatorCommand: vi.fn(() => false),
}));

vi.mock("../../process/command-queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/command-queue.js")>()),
  isGatewayDraining: hoisted.isGatewayDraining,
  hasQueuedOperatorCommand: hoisted.hasQueuedOperatorCommand,
}));

const { diskHoldFields, diskHoldOutlook, embeddedDeliveryFields, embeddedDeliveryOutlook } =
  await import("./embedded-delivery.js");

const SESSION_ID = "session-embedded-outlook";
const SESSION_KEY = "agent:daedalus:subagent:a2a-d49d3ed0";
const RUN_ID = "run-outside-webhook";

function activeHandle(overrides: Partial<EmbeddedPiQueueHandle> = {}): EmbeddedPiQueueHandle {
  return {
    queueMessage: async () => {},
    steerCustom: (message) => message,
    steerMessage: (message) => message,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    runId: RUN_ID,
    ...overrides,
  };
}

const releases: Array<() => void> = [];

function holdOrigin(runId: string, origin: Parameters<typeof holdRunTurnOrigin>[1]): void {
  releases.push(holdRunTurnOrigin(runId, origin));
}

beforeEach(() => {
  runsTesting.resetActiveEmbeddedRuns();
  resetTurnBudgetForTests();
  hoisted.isGatewayDraining.mockReset().mockReturnValue(false);
  hoisted.hasQueuedOperatorCommand.mockReset().mockReturnValue(false);
});

afterEach(() => {
  for (const release of releases.splice(0)) {
    release();
  }
  runsTesting.resetActiveEmbeddedRuns();
  resetTurnBudgetForTests();
});

describe("embeddedDeliveryFields", () => {
  it("names origin_mismatch with the cleared wording", () => {
    expect(embeddedDeliveryFields("origin_mismatch")).toEqual({
      queuedBehindTurn: true,
      queuedReason: "origin_mismatch",
      queuedNote:
        "The target has a running turn with a different origin, so your message did not join it. It is queued for a turn of its own once the running turn ends.",
    });
  });

  it("names busy with the cleared wording", () => {
    expect(embeddedDeliveryFields("busy")).toEqual({
      queuedBehindTurn: true,
      queuedReason: "busy",
      queuedNote:
        "The target has a running turn that cannot take mid-turn input right now. Your message is queued behind it until the turn can take it or ends.",
    });
  });
});

describe("embeddedDeliveryOutlook", () => {
  const insideProvenance = {
    kind: "inter_session" as const,
    sourceSessionKey: "agent:ops-manager:subagent:a2a-f4b40d95",
    sourceTool: "teammate",
    origin: "operator" as const,
  };

  it("returns undefined when no embedded run is active", () => {
    expect(
      embeddedDeliveryOutlook({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        inputProvenance: insideProvenance,
      }),
    ).toBeUndefined();
  });

  it("returns undefined when the active run accepts the steer", () => {
    holdOrigin(RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(SESSION_ID, activeHandle(), SESSION_KEY, "daedalus");

    expect(
      embeddedDeliveryOutlook({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        inputProvenance: insideProvenance,
      }),
    ).toBeUndefined();
  });

  it("returns origin_mismatch when an inside send hits an outside-held running turn (T-7e2c9a14b5f3)", () => {
    holdOrigin(RUN_ID, { origin: "hook", passedOn: false });
    setActiveEmbeddedRun(SESSION_ID, activeHandle(), SESSION_KEY, "daedalus");

    expect(
      embeddedDeliveryOutlook({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        inputProvenance: insideProvenance,
      }),
    ).toBe("origin_mismatch");
  });

  it("answers as the steer itself does for an owner turn: queued, unless a teammate's message started it", () => {
    const outlook = () =>
      embeddedDeliveryOutlook({ sessionKey: SESSION_KEY, sessionId: SESSION_ID, inputProvenance: insideProvenance });
    holdOrigin(RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(SESSION_ID, activeHandle({ ownerTurn: true }), SESSION_KEY, "daedalus");
    expect(outlook()).toBe("origin_mismatch");

    setActiveEmbeddedRun(
      SESSION_ID,
      activeHandle({ ownerTurn: true, ownerBySessionStamp: true }),
      SESSION_KEY,
      "daedalus",
    );
    expect(outlook()).toBeUndefined();
  });

  it("returns origin_mismatch when an outside send hits an inside-held running turn", () => {
    holdOrigin(RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(SESSION_ID, activeHandle(), SESSION_KEY, "daedalus");

    expect(
      embeddedDeliveryOutlook({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:other:subagent:a2a-1",
          sourceTool: "teammate",
          origin: "contact",
        },
      }),
    ).toBe("origin_mismatch");
  });

  it("returns origin_mismatch when the active run is closedToSteering", () => {
    holdOrigin(RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(SESSION_ID, activeHandle({ closedToSteering: "scheduled-task" }), SESSION_KEY, "daedalus");

    expect(
      embeddedDeliveryOutlook({
        sessionKey: SESSION_KEY,
        sessionId: SESSION_ID,
        inputProvenance: insideProvenance,
      }),
    ).toBe("origin_mismatch");
  });

  it("returns busy when the active run is not streaming, compacting, operator_waiting, or draining", () => {
    holdOrigin(RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(SESSION_ID, activeHandle({ isStreaming: () => false }), SESSION_KEY, "daedalus");
    expect(
      embeddedDeliveryOutlook({ sessionKey: SESSION_KEY, sessionId: SESSION_ID, inputProvenance: insideProvenance }),
    ).toBe("busy");

    setActiveEmbeddedRun(SESSION_ID, activeHandle({ isCompacting: () => true }), SESSION_KEY, "daedalus");
    expect(
      embeddedDeliveryOutlook({ sessionKey: SESSION_KEY, sessionId: SESSION_ID, inputProvenance: insideProvenance }),
    ).toBe("busy");

    setActiveEmbeddedRun(SESSION_ID, activeHandle(), SESSION_KEY, "daedalus");
    hoisted.hasQueuedOperatorCommand.mockReturnValueOnce(true);
    expect(
      embeddedDeliveryOutlook({ sessionKey: SESSION_KEY, sessionId: SESSION_ID, inputProvenance: insideProvenance }),
    ).toBe("busy");

    hoisted.isGatewayDraining.mockReturnValueOnce(true);
    expect(
      embeddedDeliveryOutlook({ sessionKey: SESSION_KEY, sessionId: SESSION_ID, inputProvenance: insideProvenance }),
    ).toBe("busy");
  });
});

describe("diskHoldFields and diskHoldOutlook", () => {
  const workerEntry = {
    reportsTo: "agent:ops-manager:subagent:a2a-f4b40d95",
    role: "worker",
  };
  const managerEntry = {
    reportsTo: "agent:main:main",
    role: "manager",
  };

  it("formats cleared factual hold notes for disk-critical and disk-safeguard", () => {
    expect(diskHoldFields("disk-critical")).toEqual({
      turnHeld: true,
      holdReason: "disk-critical",
      holdNote:
        "Background turns are paused: the disk is nearly full. Your message is queued and runs once space is freed.",
    });
    expect(diskHoldFields("disk-safeguard")).toEqual({
      turnHeld: true,
      holdReason: "disk-safeguard",
      holdNote: "Background turns are paused: low-disk safeguard. Your message is queued and runs once space is freed.",
    });
  });

  it("reports disk-critical for an idle team worker and prefers disk-safeguard when both are set", () => {
    expect(diskHoldOutlook({ sessionKey: SESSION_KEY, entry: workerEntry })).toBeUndefined();

    setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
    expect(diskHoldOutlook({ sessionKey: SESSION_KEY, entry: workerEntry })).toBe("disk-critical");

    setTurnBackgroundHold("disk-safeguard", "disk safeguard: agent work is blocked until space is freed");
    expect(diskHoldOutlook({ sessionKey: SESSION_KEY, entry: workerEntry })).toBe("disk-safeguard");
  });

  it("returns undefined for non-background targets (managers, top chats, harnesses) or non-disk holds", () => {
    setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
    expect(diskHoldOutlook({ sessionKey: SESSION_KEY, entry: managerEntry })).toBeUndefined();
    expect(diskHoldOutlook({ sessionKey: "agent:main:main", entry: {} })).toBeUndefined();
    expect(diskHoldOutlook({ sessionKey: "agent:agy-pc:acp:1234", entry: workerEntry })).toBeUndefined();

    resetTurnBudgetForTests();
    setTurnBackgroundHold("operator", "paused by the operator");
    expect(diskHoldOutlook({ sessionKey: SESSION_KEY, entry: workerEntry })).toBeUndefined();
  });

  it("returns undefined when an active run will take the steer immediately, and reports disk-critical when queued behind a turn", () => {
    setTurnBackgroundHold("disk-critical", "disk critical: free space is nearly exhausted");
    expect(
      diskHoldOutlook({
        sessionKey: SESSION_KEY,
        entry: workerEntry,
        activeRunWillSteer: true,
      }),
    ).toBeUndefined();
    expect(
      diskHoldOutlook({
        sessionKey: SESSION_KEY,
        entry: workerEntry,
        activeRunWillSteer: false,
      }),
    ).toBe("disk-critical");
  });
});

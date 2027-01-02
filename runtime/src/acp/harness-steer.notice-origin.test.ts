/**
 * Harness-steering checks for running harness-notice turns using the real
 * `readTurnOrigin`, `holdHarnessTurnOrigin`, and `readHarnessTurnOrigin`
 * readers (no mocks of either origin reader):
 * - the operator's own message is refused from joining a running notice turn
 *   and takes its own turn;
 * - an inside teammate's message still joins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import type { PlayerOneConfig } from "../config/config.js";
import { turnProvenanceStamp } from "../sessions/message-origin.js";
import { holdHarnessTurnOrigin, resetHarnessTurnOriginsForTests } from "./control-plane/harness-turn-origin.js";

const hoisted = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  hasRunningTurn: vi.fn(),
  runningTurnOffersSteering: vi.fn(),
  steerTurn: vi.fn(),
  hasLiveTurn: vi.fn(() => false),
  sessionOrigin: new Map<string, "operator" | "contact">(),
}));

vi.mock("./control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: hoisted.resolveSession,
    hasRunningTurn: hoisted.hasRunningTurn,
    hasLiveTurn: hoisted.hasLiveTurn,
    isSettingUpTurn: () => false,
    runningTurnOffersSteering: hoisted.runningTurnOffersSteering,
    steerTurn: hoisted.steerTurn,
  }),
}));

vi.mock("../sessions/session-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessions/session-origin.js")>();
  const readOrigin = (sessionKey: string | undefined) =>
    sessionKey ? hoisted.sessionOrigin.get(sessionKey) : undefined;
  return {
    ...actual,
    readSessionOrigin: readOrigin,
    noticeOriginForSession: readOrigin,
    readSessionNoticeOrigin: readOrigin,
    readSessionLastTurnOrigin: () => undefined,
    readSessionLastTurnRecorded: () => false,
    readSessionScheduledJobs: () => ({}),
    readSessionLastTurnScheduledJobs: () => ({}),
    readSessionCreatorOrigin: readOrigin,
    readSessionStartedBy: () => undefined,
    readSessionAgentCreated: () => false,
  };
});

vi.mock("../agents/harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness-permissions/index.js")>()),
  harnessTurnOutsideRefusal: () => undefined,
  scheduledHarnessTurnRefusal: async () => undefined,
  harnessAgentUseRefusal: async () => undefined,
}));

vi.mock("../sessions/team-chat-turn-chain.js", () => ({
  advanceTeamChatTurnChain: vi.fn(),
}));

vi.mock("./runtime/session-meta.js", () => ({
  readAcpSessionEntry: () => undefined,
}));

vi.mock("../agents/current-time.js", () => ({
  buildAgentRequestTimeContext: () => "Current time: test",
}));

vi.mock("../agents/prompt/operator-section.js", () => ({
  operatorTimeZoneForTurn: () => "UTC",
}));

vi.mock("../process/command-queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/command-queue.js")>()),
  isGatewayDraining: () => false,
}));

const { harnessDeliveryOutlook, steerIntoHarnessTurn } = await import("./harness-steer.js");

const cfg = {} as PlayerOneConfig;
const HARNESS_CHAT = "agent:planner:chat:cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TEAMMATE = "agent:main:subagent:worker-1";

describe("harness steering during a running notice turn (real origin readers)", () => {
  beforeEach(() => {
    resetHarnessTurnOriginsForTests();
    resetRunTurnOriginsForTest();
    hoisted.sessionOrigin.clear();
    hoisted.sessionOrigin.set(HARNESS_CHAT, "operator");
    hoisted.sessionOrigin.set(TEAMMATE, "operator");
    hoisted.resolveSession.mockReturnValue({
      kind: "ready",
      sessionKey: HARNESS_CHAT,
      meta: { agent: "claude" },
    });
    hoisted.hasRunningTurn.mockReturnValue(true);
    hoisted.runningTurnOffersSteering.mockReturnValue(true);
    hoisted.steerTurn.mockReset();
    hoisted.steerTurn.mockResolvedValue("injected");
  });

  afterEach(() => {
    resetHarnessTurnOriginsForTests();
    resetRunTurnOriginsForTest();
  });

  it("refuses the operator's own message from joining a running notice turn while letting an inside teammate join", async () => {
    // Derive the running notice turn using the REAL readTurnOrigin + holdHarnessTurnOrigin.
    const noticeOrigin = readTurnOrigin({
      sessionKey: HARNESS_CHAT,
      inputProvenance: {
        kind: "internal_system",
        sourceTool: "acp-progress",
        origin: "operator",
      },
      inputSystemEntry: {
        type: "acp-progress",
        text: "coder-1 run failed. Check its chat for the error.",
      },
    });
    expect(noticeOrigin.origin).toBe("operator");
    expect(noticeOrigin.ownerAuthorityWithheld).toBe(true);

    const release = holdHarnessTurnOrigin({
      sessionKey: HARNESS_CHAT,
      runId: "run-notice-real",
      origin: noticeOrigin,
    });
    try {
      const operatorInput = {
        cfg,
        sessionKey: HARNESS_CHAT,
        senderIsOwner: true,
        inputProvenance: { kind: "external_user" as const, sourceChannel: "webchat", origin: "operator" as const },
      };
      // Outlook tells the sender it cannot join (`origin_mismatch`) and queues as its own turn.
      expect(await harnessDeliveryOutlook(operatorInput)).toEqual({ queued: "origin_mismatch" });
      // Steer itself is refused (`origin-differs`), and steerTurn is never called.
      expect(await steerIntoHarnessTurn({ ...operatorInput, text: "Operator message" })).toBe("origin-differs");
      expect(hoisted.steerTurn).not.toHaveBeenCalled();

      // An inside teammate's message STILL joins the running notice turn.
      const teammateInput = {
        cfg,
        sessionKey: HARNESS_CHAT,
        inputProvenance: {
          kind: "inter_session" as const,
          sourceTool: "teammate",
          sourceSessionKey: TEAMMATE,
          origin: "operator" as const,
        },
      };
      expect(await harnessDeliveryOutlook(teammateInput)).toBe("joins-turn");
      expect(await steerIntoHarnessTurn({ ...teammateInput, text: "Teammate update" })).toBe("injected");
      expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });

  it("keeps a harness notice out of a running turn of the same origin", async () => {
    const release = holdHarnessTurnOrigin({
      sessionKey: HARNESS_CHAT,
      runId: "run-operator",
      origin: { origin: "operator", passedOn: false },
    });
    try {
      const steer = (type: "acp-progress" | "wait-ended" | "open-wait", data?: Record<string, unknown>) =>
        steerIntoHarnessTurn({
          cfg,
          sessionKey: HARNESS_CHAT,
          text: "coder-1 update.",
          inputProvenance: { kind: "internal_system", sourceTool: type, origin: "operator" },
          systemEntry: {
            type,
            text: "coder-1 update.",
            idempotencyKey: `same-origin-${type}`,
            ...(data ? { data } : {}),
          },
        });
      expect(await steer("acp-progress")).toBe("origin-differs");
      expect(await steer("wait-ended", { outcome: "ended", ownerAuthorityWithheld: true })).toBe("origin-differs");
      expect(await steer("open-wait", { to: "manager", ownerAuthorityWithheld: true })).toBe("origin-differs");
      expect(hoisted.steerTurn).not.toHaveBeenCalled();
      // Any other wait notice is taken as before.
      expect(await steer("wait-ended", { outcome: "died" })).toBe("injected");
      expect(await steer("open-wait", { to: "manager" })).toBe("injected");
    } finally {
      release();
    }
  });

  it("keeps a marked harness report in its own turn when the running turn lacks ownerAuthorityWithheld, while plain reports, teammates, and lock notices still join", async () => {
    const release = holdHarnessTurnOrigin({
      sessionKey: HARNESS_CHAT,
      runId: "run-operator-owner",
      origin: { origin: "operator", passedOn: false },
    });
    try {
      const reportBase = {
        cfg,
        sessionKey: HARNESS_CHAT,
        inputProvenance: {
          kind: "remote_peer" as const,
          sourceChannel: "mcp",
          sourceTool: "player-one-mcp",
          remoteAuthor: {
            kind: "agent" as const,
            displayName: "coder",
            peerId: "mcp:agent:claude:acp:11111111-1111-4111-8111-111111111111",
          },
        },
      };
      const markedReport = {
        ...reportBase,
        inputProvenance: {
          ...reportBase.inputProvenance,
          ...turnProvenanceStamp({ origin: "operator", passedOn: true, ownerAuthorityWithheld: true }),
        },
      };
      expect(await harnessDeliveryOutlook(markedReport)).toEqual({ queued: "origin_mismatch" });
      expect(await steerIntoHarnessTurn({ ...markedReport, text: "Done after notice." })).toBe("origin-differs");
      expect(hoisted.steerTurn).not.toHaveBeenCalled();

      const plainReport = {
        ...reportBase,
        inputProvenance: {
          ...reportBase.inputProvenance,
          ...turnProvenanceStamp({ origin: "operator", passedOn: true }),
        },
      };
      expect(await harnessDeliveryOutlook(plainReport)).toBe("joins-turn");
      expect(await steerIntoHarnessTurn({ ...plainReport, text: "Done." })).toBe("injected");

      const teammateInput = {
        cfg,
        sessionKey: HARNESS_CHAT,
        inputProvenance: {
          kind: "inter_session" as const,
          sourceTool: "teammate",
          sourceSessionKey: TEAMMATE,
          origin: "operator" as const,
        },
      };
      expect(await harnessDeliveryOutlook(teammateInput)).toBe("joins-turn");
      expect(await steerIntoHarnessTurn({ ...teammateInput, text: "Teammate update." })).toBe("injected");

      const lockNotice = {
        cfg,
        sessionKey: HARNESS_CHAT,
        systemEntry: {
          type: "lock" as const,
          text: 'You now hold the exclusive lock "machine:runner-a".',
          idempotencyKey: "lock:claim-1:granted",
          data: {
            source: "lock",
            event: "granted",
            resource: "machine:runner-a",
            claimId: "claim-1",
            kind: "exclusive",
          },
        },
      };
      expect(await harnessDeliveryOutlook(lockNotice)).toBe("joins-turn");
      expect(await steerIntoHarnessTurn({ ...lockNotice, text: lockNotice.systemEntry.text })).toBe("injected");
      expect(hoisted.steerTurn).toHaveBeenCalledTimes(3);
    } finally {
      release();
    }
  });

  it("lets a marked harness report join a running turn that also carries ownerAuthorityWithheld", async () => {
    const noticeOrigin = readTurnOrigin({
      sessionKey: HARNESS_CHAT,
      inputProvenance: {
        kind: "internal_system",
        sourceTool: "acp-progress",
        origin: "operator",
      },
      inputSystemEntry: {
        type: "acp-progress",
        text: "coder-1 run failed. Check its chat for the error.",
      },
    });
    expect(noticeOrigin.ownerAuthorityWithheld).toBe(true);

    const release = holdHarnessTurnOrigin({
      sessionKey: HARNESS_CHAT,
      runId: "run-notice-withheld",
      origin: noticeOrigin,
    });
    try {
      const markedReport = {
        cfg,
        sessionKey: HARNESS_CHAT,
        inputProvenance: {
          kind: "remote_peer" as const,
          sourceChannel: "mcp",
          sourceTool: "player-one-mcp",
          remoteAuthor: {
            kind: "agent" as const,
            displayName: "coder",
            peerId: "mcp:agent:claude:acp:11111111-1111-4111-8111-111111111111",
          },
          ...turnProvenanceStamp({ origin: "operator", passedOn: true, ownerAuthorityWithheld: true }),
        },
      };
      expect(await harnessDeliveryOutlook(markedReport)).toBe("joins-turn");
      expect(await steerIntoHarnessTurn({ ...markedReport, text: "Done after notice." })).toBe("injected");
      expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
    } finally {
      release();
    }
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import type { TeamChatRunContext } from "../sessions/team-chat.js";

/**
 * The one door that adds a message to a coding harness's running turn (`harness-steer.ts`): what it refuses before
 * anything is sent, what the running turn is handed when it does steer, and what a sender is told in advance.
 */

const hoisted = vi.hoisted(() => {
  const resolveSession = vi.fn();
  const hasRunningTurn = vi.fn();
  const runningTurnOffersSteering = vi.fn();
  const steerTurn = vi.fn();
  const hasLiveTurn = vi.fn(() => false);
  const isSettingUpTurn = vi.fn((_sessionKey: string) => false);
  const absentComputerNameOf = vi.fn((): string | undefined => undefined);
  return {
    hasLiveTurn,
    isSettingUpTurn,
    absentComputerNameOf,
    resolveSession,
    hasRunningTurn,
    runningTurnOffersSteering,
    steerTurn,
    manager: {
      resolveSession,
      hasRunningTurn,
      hasLiveTurn,
      isSettingUpTurn,
      absentComputerNameOf,
      runningTurnOffersSteering,
      steerTurn,
    },
    readTurnOrigin: vi.fn(),
    readHarnessTurnOrigin: vi.fn(),
    harnessTurnOutsideRefusal: vi.fn(),
    scheduledHarnessTurnRefusal: vi.fn((): Promise<string | undefined> => Promise.resolve(undefined)),
    harnessAgentUseRefusal: vi.fn(async (): Promise<string | undefined> => undefined),
    advanceTeamChatTurnChain: vi.fn(),
    readAcpSessionEntry: vi.fn(),
    isGatewayDraining: vi.fn(() => false),
  };
});

vi.mock("./control-plane/manager.js", () => ({
  getAcpSessionManager: () => hoisted.manager,
}));
vi.mock("./control-plane/harness-turn-origin.js", () => ({
  readHarnessTurnOrigin: hoisted.readHarnessTurnOrigin,
}));
vi.mock("../agents/turn-origin.js", () => ({
  readTurnOrigin: hoisted.readTurnOrigin,
  operatorJoinsRun: () => () => {},
}));
vi.mock("../agents/harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/harness-permissions/index.js")>()),
  harnessTurnOutsideRefusal: hoisted.harnessTurnOutsideRefusal,
  scheduledHarnessTurnRefusal: hoisted.scheduledHarnessTurnRefusal,
  harnessAgentUseRefusal: hoisted.harnessAgentUseRefusal,
}));
vi.mock("../sessions/team-chat-turn-chain.js", () => ({
  advanceTeamChatTurnChain: hoisted.advanceTeamChatTurnChain,
}));
vi.mock("./runtime/session-meta.js", () => ({
  readAcpSessionEntry: hoisted.readAcpSessionEntry,
}));
vi.mock("../agents/current-time.js", () => ({
  buildAgentRequestTimeContext: () => "Current time: test",
}));
vi.mock("../agents/prompt/operator-section.js", () => ({
  operatorTimeZoneForTurn: () => "UTC",
}));

vi.mock("../process/command-queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/command-queue.js")>()),
  isGatewayDraining: hoisted.isGatewayDraining,
}));

const { HARNESS_STEER_ARM_MAX_MS, harnessDeliveryOutlook, steerIntoHarnessTurn, steerIntoHarnessTurnWhenItStarts } =
  await import("./harness-steer.js");

const cfg = {} as PlayerOneConfig;
const HARNESS = "agent:claude:acp:11111111-1111-1111-1111-111111111111";
const SENDER = "agent:main:subagent:helper";
const OPERATOR: TurnOrigin = { origin: "operator", passedOn: false };

function readyHarness(): void {
  hoisted.resolveSession.mockReturnValue({
    kind: "ready",
    sessionKey: HARNESS,
    meta: { agent: "claude" },
  });
  hoisted.hasRunningTurn.mockReturnValue(true);
  hoisted.runningTurnOffersSteering.mockReturnValue(true);
  hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: OPERATOR });
  hoisted.readTurnOrigin.mockReturnValue(OPERATOR);
  hoisted.harnessTurnOutsideRefusal.mockReturnValue(undefined);
  hoisted.steerTurn.mockResolvedValue("injected");
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.hasLiveTurn.mockReturnValue(false);
  hoisted.isSettingUpTurn.mockReset().mockReturnValue(false);
  hoisted.absentComputerNameOf.mockReturnValue(undefined);
  hoisted.readAcpSessionEntry.mockReturnValue(undefined);
  hoisted.scheduledHarnessTurnRefusal.mockResolvedValue(undefined);
  hoisted.harnessAgentUseRefusal.mockResolvedValue(undefined);
  readyHarness();
});

// A-1127-11: a controller agent's steer into a person's own running turn is no person's own chat, so it joins nothing
// while the harness agent's account has its "Let my agents use it" switch off.
describe("a steer while the harness agent's account is off", () => {
  const CONTROLLER: InputProvenance = {
    kind: "inter_session",
    sourceSessionKey: SENDER,
    origin: "operator",
  };

  it("is agent-use-off, asked on the steer's own turn, and nothing is sent", async () => {
    hoisted.readTurnOrigin.mockReturnValue({ origin: "operator", passedOn: true });
    hoisted.readHarnessTurnOrigin.mockReturnValue({
      runId: "run-1",
      origin: { origin: "operator", passedOn: true },
    });
    hoisted.harnessAgentUseRefusal.mockResolvedValue("gem runs on an account whose switch is off.");
    await expect(
      steerIntoHarnessTurn({
        cfg,
        sessionKey: HARNESS,
        text: "change course",
        inputProvenance: CONTROLLER,
      }),
    ).resolves.toBe("agent-use-off");
    expect(hoisted.harnessAgentUseRefusal).toHaveBeenCalledWith({
      sessionKey: HARNESS,
      origin: { origin: "operator", passedOn: true },
      inputProvenance: CONTROLLER,
    });
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("joins the turn while the switch lets it", async () => {
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("injected");
  });
});

describe("steerIntoHarnessTurn", () => {
  it("a session that is no ready harness is not-harness", async () => {
    hoisted.resolveSession.mockReturnValue({ kind: "none", sessionKey: HARNESS });
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("not-harness");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("a harness with no running turn is no-turn", async () => {
    hoisted.hasRunningTurn.mockReturnValue(false);
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("no-turn");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("a running turn that offers no steering is unsupported, and nothing is sent to it", async () => {
    hoisted.runningTurnOffersSteering.mockReturnValue(false);
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("unsupported");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("a message of another origin than the running turn's is origin-differs", async () => {
    hoisted.readTurnOrigin.mockReturnValue({ origin: "contact", passedOn: false });
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("origin-differs");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("a message from other scheduled jobs than the running turn's is origin-differs", async () => {
    hoisted.readHarnessTurnOrigin.mockReturnValue({
      runId: "run-1",
      origin: { ...OPERATOR, scheduledJobs: ["a"] },
    });
    hoisted.readTurnOrigin.mockReturnValue({ ...OPERATOR, scheduledJobs: ["b"] });
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("origin-differs");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("the same scheduled jobs in another order count as the same origin", async () => {
    hoisted.readHarnessTurnOrigin.mockReturnValue({
      runId: "run-1",
      origin: { ...OPERATOR, scheduledJobs: ["a", "b"] },
    });
    hoisted.readTurnOrigin.mockReturnValue({ ...OPERATOR, scheduledJobs: ["b", "a"] });
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("injected");
  });

  it("a message whose own turn would be refused as outside is origin-differs", async () => {
    hoisted.harnessTurnOutsideRefusal.mockReturnValue("refused: outside");
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("origin-differs");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("a running turn nobody recorded (no run id) is origin-differs", async () => {
    hoisted.readHarnessTurnOrigin.mockReturnValue({ origin: OPERATOR });
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi" })).resolves.toBe("origin-differs");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("an operator message is handed to the running turn as sent, under a time line, with a row carrying its client id", async () => {
    const result = await steerIntoHarnessTurn({
      cfg,
      sessionKey: HARNESS,
      text: "also check the tests",
      clientMessageId: "client-1",
    });

    expect(result).toBe("injected");
    expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
    const call = hoisted.steerTurn.mock.calls[0]?.[0] as {
      sessionKey: string;
      text: string;
      row: Record<string, unknown>;
      doNotCutToolCalls?: boolean;
    };
    expect(call.sessionKey).toBe(HARNESS);
    expect(call.doNotCutToolCalls).toBeUndefined();
    expect(call.text).toBe("Current time: test\n\nalso check the tests");
    expect(call.row).toMatchObject({
      role: "user",
      content: "also check the tests",
      clientMessageId: "client-1",
      idempotencyKey: "client-1",
    });
  });

  // The memory nudge's R0 is for a brief that starts a turn; a message from the lead that joins a running one is a
  // follow-up, and reads as it was sent.
  it("the lead's message steered into a coder with history gets no new-brief line", async () => {
    hoisted.readAcpSessionEntry.mockReturnValue({
      entry: {
        sessionId: "s",
        updatedAt: 1,
        spawnedBy: SENDER,
        harnessContextFill: { at: 1, turns: 5, used: 600_000 },
      },
    });
    const provenance: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: SENDER,
      sourceTool: "sessions_send",
    };

    await expect(
      steerIntoHarnessTurn({
        cfg,
        sessionKey: HARNESS,
        text: "and the tests",
        inputProvenance: provenance,
      }),
    ).resolves.toBe("injected");

    const call = hoisted.steerTurn.mock.calls[0]?.[0] as { text: string };
    expect(call.text).toContain("From your manager");
    expect(call.text).not.toContain("new-brief");
  });

  it("a teammate's message is handed over with its team-chat guidance, its row stamped and its chain advanced", async () => {
    const provenance: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: SENDER,
      sourceTool: "teammate",
    };
    const chain = { id: "chain-1", hop: 2 };
    const teamChat: TeamChatRunContext = {
      record: {
        threadId: "thread-1",
        replyId: "reply-1",
        fromAgentId: "main",
        fromSessionKey: SENDER,
        toAgentId: "claude",
        toSessionKey: HARNESS,
        deliveryMode: "wake",
        direction: "incoming",
        chain,
      },
    };

    const result = await steerIntoHarnessTurn({
      cfg,
      sessionKey: HARNESS,
      text: "the build is green",
      clientMessageId: "delivery-1",
      inputProvenance: provenance,
      teamChat,
    });

    expect(result).toBe("injected");
    const call = hoisted.steerTurn.mock.calls[0]?.[0] as {
      text: string;
      row: Record<string, unknown>;
    };
    expect(call.text).toContain("the build is green");
    expect(call.text).toContain(`fromSessionKey=${SENDER}`);
    expect(call.text).toContain("[How to answer this message]");
    expect(call.row).toMatchObject({
      role: "user",
      content: "the build is green",
      clientMessageId: "delivery-1",
      provenance,
      teamChat: { threadId: "thread-1", direction: "incoming", fromSessionKey: SENDER },
    });
    expect(hoisted.advanceTeamChatTurnChain).toHaveBeenCalledWith(HARNESS, chain);
  });

  it("a steer the harness did not take advances no chain", async () => {
    hoisted.steerTurn.mockResolvedValue("failed");
    const provenance: InputProvenance = {
      kind: "inter_session",
      sourceSessionKey: SENDER,
      chain: { id: "c", hop: 1 },
    };
    await expect(
      steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "hi", inputProvenance: provenance }),
    ).resolves.toBe("failed");
    expect(hoisted.advanceTeamChatTurnChain).not.toHaveBeenCalled();
  });

  it("steers a run-result system notice under Arc's notice tag with a typed system transcript row (T-1201)", async () => {
    const provenance: InputProvenance = {
      kind: "internal_system",
      sourceTool: "run-result",
      origin: "operator",
    };
    const systemEntry = {
      type: "run-result" as const,
      idempotencyKey: "run-result:whk_1",
      text: "A run you started on another machine has reported back: it passed (tsgo, on runner-a).",
      data: { source: "run-notice", endpointId: "whk_1", status: "pass" },
    };

    const result = await steerIntoHarnessTurn({
      cfg,
      sessionKey: HARNESS,
      text: systemEntry.text,
      clientMessageId: "run-result:whk_1",
      inputProvenance: provenance,
      systemEntry,
    });

    expect(result).toBe("injected");
    expect(hoisted.readTurnOrigin).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        inputProvenance: provenance,
        inputSystemEntries: [systemEntry],
        trigger: "user",
      }),
    );
    expect(hoisted.scheduledHarnessTurnRefusal).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        origin: OPERATOR,
        inputProvenance: provenance,
        systemEntries: [systemEntry],
        cfg,
      }),
    );
    const call = hoisted.steerTurn.mock.calls[0]?.[0] as {
      text: string;
      row: Record<string, unknown>;
      doNotCutToolCalls?: boolean;
    };
    expect(call.doNotCutToolCalls).toBe(true);
    expect(call.text).toContain("[System notice from Arc (run-result). Not the operator, and not your manager.]");
    expect(call.text).toContain("it passed (tsgo, on runner-a)");
    expect(call.row).toMatchObject({
      role: "user",
      idempotencyKey: "run-result:whk_1",
      playerOneSystem: {
        type: "run-result",
        data: { source: "run-notice", endpointId: "whk_1", status: "pass" },
      },
    });
  });

  it("refuses to steer a passive system notice (such as api-error) as unsupported (T-1201)", async () => {
    const systemEntry = {
      type: "api-error" as const,
      idempotencyKey: "api-error:1",
      text: "the provider failed",
    };
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: systemEntry.text, systemEntry })).resolves.toBe(
      "unsupported",
    );
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("refuses a system notice when scheduledHarnessTurnRefusal rejects it (T-1201)", async () => {
    hoisted.scheduledHarnessTurnRefusal.mockResolvedValue("scheduled turn refused");
    const systemEntry = {
      type: "run-result" as const,
      idempotencyKey: "run-result:2",
      text: "Run passed.",
    };
    await expect(steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: systemEntry.text, systemEntry })).resolves.toBe(
      "origin-differs",
    );
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });
});

describe("a steered message keeps its own origin and authority, never the running turn's", () => {
  const fromAgent: InputProvenance = {
    kind: "inter_session",
    sourceSessionKey: SENDER,
    sourceTool: "teammate",
  };
  const fromOperator: InputProvenance = { kind: "external_user", sourceChannel: "webchat" };
  const AGENT_TURN: TurnOrigin = { origin: "api", passedOn: true };

  /** Each message's own origin, read from its own provenance: an agent's is passed on, the operator's is not. */
  function originsByProvenance(): void {
    hoisted.readTurnOrigin.mockImplementation((params: { inputProvenance?: InputProvenance }) =>
      params.inputProvenance?.kind === "inter_session" ? AGENT_TURN : OPERATOR,
    );
  }

  it("an agent's message into a turn the operator started is origin-differs, and nothing is sent", async () => {
    originsByProvenance();
    hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: OPERATOR });

    await expect(
      steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "do it", inputProvenance: fromAgent }),
    ).resolves.toBe("origin-differs");
    expect(hoisted.readTurnOrigin).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: HARNESS, inputProvenance: fromAgent }),
    );
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("the operator's message into a turn an agent started is origin-differs, and nothing is sent", async () => {
    originsByProvenance();
    hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: AGENT_TURN });

    await expect(
      steerIntoHarnessTurn({
        cfg,
        sessionKey: HARNESS,
        text: "stop that",
        inputProvenance: fromOperator,
        senderIsOwner: true,
        messageChannel: "webchat",
      }),
    ).resolves.toBe("origin-differs");
    // Judged as its own turn would be: its provenance, owner standing and channel, as a user's message.
    expect(hoisted.readTurnOrigin).toHaveBeenCalledWith(
      expect.objectContaining({
        inputProvenance: fromOperator,
        senderIsOwner: true,
        messageChannel: "webchat",
        trigger: "user",
      }),
    );
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("an input whose own turn would be refused as outside is origin-differs, whatever the running turn's origin", async () => {
    originsByProvenance();
    hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: AGENT_TURN });
    hoisted.harnessTurnOutsideRefusal.mockReturnValue("outside turns may not drive this harness");

    await expect(
      steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "do it", inputProvenance: fromAgent }),
    ).resolves.toBe("origin-differs");
    expect(hoisted.harnessTurnOutsideRefusal).toHaveBeenCalledWith(HARNESS, AGENT_TURN, {});
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  // The #208 second look, item 8: the gate asks with the driver the runtime stamped on the message, as the delivery door
  // does, so a steer from a session that may not drive (sandboxed, public, a group) is refused here too.
  it("asks the inside rule with the message's stamped driver", async () => {
    originsByProvenance();
    hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: AGENT_TURN });
    hoisted.harnessTurnOutsideRefusal.mockReturnValue("the driver may not drive this harness");
    const driven = { ...fromAgent, driverSessionKey: "agent:lead:subagent:sandboxed" };

    await expect(
      steerIntoHarnessTurn({ cfg, sessionKey: HARNESS, text: "do it", inputProvenance: driven }),
    ).resolves.toBe("origin-differs");
    expect(hoisted.harnessTurnOutsideRefusal).toHaveBeenCalledWith(HARNESS, AGENT_TURN, {
      driverSessionKey: "agent:lead:subagent:sandboxed",
    });
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("an injected agent's message keeps its inter_session provenance and its own team-chat record", async () => {
    originsByProvenance();
    hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: AGENT_TURN });
    const teamChat: TeamChatRunContext = {
      record: {
        threadId: "thread-own",
        fromAgentId: "main",
        fromSessionKey: SENDER,
        toAgentId: "claude",
        toSessionKey: HARNESS,
        deliveryMode: "wake",
        direction: "incoming",
      },
    };

    await expect(
      steerIntoHarnessTurn({
        cfg,
        sessionKey: HARNESS,
        text: "do it",
        inputProvenance: fromAgent,
        teamChat,
      }),
    ).resolves.toBe("injected");
    const [steered] = hoisted.steerTurn.mock.calls.at(0) ?? [];
    const row = (steered as { row: Record<string, unknown> }).row;
    expect(row.provenance).toEqual(fromAgent);
    expect(row.teamChat).toMatchObject({ threadId: "thread-own", fromSessionKey: SENDER });
    expect(row).not.toHaveProperty("origin");
  });

  it("an injected operator's message keeps its external_user provenance and carries no team-chat record", async () => {
    originsByProvenance();
    hoisted.readHarnessTurnOrigin.mockReturnValue({ runId: "run-1", origin: OPERATOR });

    await expect(
      steerIntoHarnessTurn({
        cfg,
        sessionKey: HARNESS,
        text: "and the docs",
        inputProvenance: fromOperator,
      }),
    ).resolves.toBe("injected");
    const [steered] = hoisted.steerTurn.mock.calls.at(0) ?? [];
    const row = (steered as { row: Record<string, unknown> }).row;
    expect(row.provenance).toEqual(fromOperator);
    expect(row).not.toHaveProperty("teamChat");
    expect(row).not.toHaveProperty("origin");
  });
});

describe("harnessDeliveryOutlook", () => {
  const outlook = () => harnessDeliveryOutlook({ cfg, sessionKey: HARNESS });

  it("a running turn that can take the message joins it", async () => {
    expect(await outlook()).toBe("joins-turn");
  });

  it("a running turn without steering means queued for busy", async () => {
    hoisted.runningTurnOffersSteering.mockReturnValue(false);
    expect(await outlook()).toEqual({ queued: "busy" });
  });

  it("a running turn of another origin means queued for origin_mismatch", async () => {
    hoisted.readTurnOrigin.mockReturnValue({ origin: "contact", passedOn: false });
    expect(await outlook()).toEqual({ queued: "origin_mismatch" });
  });

  it("a draining gateway means queued for busy: the send waits for the next process", async () => {
    hoisted.isGatewayDraining.mockReturnValueOnce(true);
    expect(await outlook()).toEqual({ queued: "busy" });
  });

  it("a harness between turns, with one about to start, says the message joins the next turn", async () => {
    hoisted.hasRunningTurn.mockReturnValue(false);
    hoisted.hasLiveTurn.mockReturnValue(true);
    expect(await outlook()).toBe("next-turn");
    hoisted.isGatewayDraining.mockReturnValueOnce(true);
    expect(await outlook()).toEqual({ queued: "busy" });
  });

  it("a harness whose computer is not connected says the message waits for that computer, unless a turn still runs", async () => {
    hoisted.absentComputerNameOf.mockReturnValue("work-pc");
    expect(await outlook()).toBe("joins-turn");
    hoisted.hasRunningTurn.mockReturnValue(false);
    expect(await outlook()).toEqual({ queued: "computer_away", computerName: "work-pc" });
  });

  it("an idle harness or no harness says nothing", async () => {
    hoisted.hasRunningTurn.mockReturnValue(false);
    expect(await outlook()).toBeUndefined();
    hoisted.resolveSession.mockReturnValue({ kind: "none", sessionKey: HARNESS });
    expect(await outlook()).toBeUndefined();
  });

  // A-1127-11: the outlook asks the same agent-use rule the steer does, so a steer it would refuse is never announced
  // as joining a turn; the sender is told the refusal instead.
  it("is the refusal, with its sentence, when the harness agent's account takes only a person's own chat", async () => {
    hoisted.harnessAgentUseRefusal.mockResolvedValue("gem runs on an account whose switch is off.");
    expect(await outlook()).toEqual({ refused: "gem runs on an account whose switch is off." });
    hoisted.hasRunningTurn.mockReturnValue(false);
    hoisted.hasLiveTurn.mockReturnValue(true);
    expect(await outlook()).toEqual({ refused: "gem runs on an account whose switch is off." });
  });

  it("only reads the gate: nothing is sent", async () => {
    await outlook();
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });
});

/**
 * A steer that meets the gap between two queued turns waits for the next one, instead of falling back to the queue and
 * waiting behind that whole turn (25 Nov 2026, 09c5c458: 212 s late, after messages sent after it).
 */
describe("steerIntoHarnessTurnWhenItStarts", () => {
  function clock() {
    let at = 0;
    const slept: number[] = [];
    return {
      slept,
      now: () => at,
      sleep: async (ms: number) => {
        slept.push(ms);
        at += ms;
      },
    };
  }
  const steerInput = () => ({ cfg, sessionKey: HARNESS, text: "hello", clientMessageId: "m-1" });

  it("joins a running turn at once, without waiting", async () => {
    const time = clock();
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => false, ...time })).resolves.toBe(
      "injected",
    );
    expect(time.slept).toEqual([]);
  });

  it("waits for a coming turn to start, then joins it", async () => {
    const time = clock();
    hoisted.hasRunningTurn.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false);
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => true, ...time })).resolves.toBe(
      "injected",
    );
    expect(time.slept.length).toBe(3);
    expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
  });

  it("answers no-turn at once when nothing is coming: an idle harness's message falls back as before", async () => {
    const time = clock();
    hoisted.hasRunningTurn.mockReturnValue(false);
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => false, ...time })).resolves.toBe(
      "no-turn",
    );
    expect(time.slept).toEqual([]);
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("stops waiting once the coming turn is gone", async () => {
    const time = clock();
    hoisted.hasRunningTurn.mockReturnValue(false);
    const coming = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: coming, ...time })).resolves.toBe(
      "no-turn",
    );
    expect(time.slept.length).toBe(2);
  });

  it("gives up on a coming turn that never starts, at the arm's bound", async () => {
    const time = clock();
    hoisted.hasRunningTurn.mockReturnValue(false);
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => true, ...time })).resolves.toBe(
      "no-turn",
    );
    expect(time.now()).toBeGreaterThanOrEqual(HARNESS_STEER_ARM_MAX_MS);
    expect(time.now()).toBeLessThan(HARNESS_STEER_ARM_MAX_MS + 1_000);
  });

  it("stays armed for as long as the turn is being set up, past the bound, then joins it", async () => {
    const time = clock();
    const setUpMs = HARNESS_STEER_ARM_MAX_MS * 3;
    hoisted.isSettingUpTurn.mockImplementation(() => time.now() < setUpMs);
    hoisted.hasRunningTurn.mockImplementation(() => time.now() >= setUpMs);
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => true, ...time })).resolves.toBe(
      "injected",
    );
    expect(time.now()).toBeGreaterThanOrEqual(setUpMs);
    expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
  });

  it("offers nothing to a turn whose session is there but whose prompt has not gone", async () => {
    const time = clock();
    hoisted.isSettingUpTurn.mockImplementation(() => time.now() < 400);
    hoisted.steerTurn.mockImplementation(async () => {
      expect(time.now()).toBeGreaterThanOrEqual(400);
      return "injected";
    });
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => true, ...time })).resolves.toBe(
      "injected",
    );
    expect(hoisted.steerTurn).toHaveBeenCalledTimes(1);
  });

  it("a harness whose turn is being set up has not said yet whether it takes messages", async () => {
    hoisted.runningTurnOffersSteering.mockReturnValue(false);
    hoisted.isSettingUpTurn.mockReturnValue(true);
    await expect(steerIntoHarnessTurn(steerInput())).resolves.toBe("no-turn");
  });

  it("joins nothing once its message was taken back", async () => {
    const time = clock();
    hoisted.hasRunningTurn.mockImplementation(() => time.now() >= 400);
    await expect(
      steerIntoHarnessTurnWhenItStarts(
        { ...steerInput(), withdrawn: () => time.now() >= 400 },
        { turnComing: () => true, ...time },
      ),
    ).resolves.toBe("no-turn");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("does not wait on a refusal: only a missing turn is waited out", async () => {
    const time = clock();
    hoisted.runningTurnOffersSteering.mockReturnValue(false);
    await expect(steerIntoHarnessTurnWhenItStarts(steerInput(), { turnComing: () => true, ...time })).resolves.toBe(
      "unsupported",
    );
    expect(time.slept).toEqual([]);
  });

  it("drops immediately and never steers when shouldDrop flips to drop while armed", async () => {
    const time = clock();
    hoisted.hasRunningTurn.mockImplementation(() => time.now() >= 400);
    await expect(
      steerIntoHarnessTurnWhenItStarts(
        { ...steerInput(), shouldDrop: () => (time.now() >= 200 ? "drop" : "keep") },
        { turnComing: () => true, ...time },
      ),
    ).resolves.toBe("dropped");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();
  });

  it("returns dropped when shouldDrop flips to drop after async checks or inside steerTurn withdrawn", async () => {
    let verdict: "keep" | "drop" | "defer" = "keep";
    hoisted.harnessAgentUseRefusal.mockImplementationOnce(async () => {
      verdict = "drop";
      return undefined;
    });
    await expect(steerIntoHarnessTurn({ ...steerInput(), shouldDrop: () => verdict })).resolves.toBe("dropped");
    expect(hoisted.steerTurn).not.toHaveBeenCalled();

    // Claim ends while steerTurn waits for its place: withdrawn reports true and steer returns dropped.
    verdict = "keep";
    hoisted.steerTurn.mockImplementationOnce(async (params: { withdrawn?: () => boolean }) => {
      verdict = "drop";
      return params.withdrawn?.() ? "no-turn" : "injected";
    });
    await expect(steerIntoHarnessTurn({ ...steerInput(), shouldDrop: () => verdict })).resolves.toBe("dropped");

    // Uncertain check (defer) falls back to the queue as no-turn without steering.
    await expect(steerIntoHarnessTurn({ ...steerInput(), shouldDrop: () => "defer" })).resolves.toBe("no-turn");
  });
});

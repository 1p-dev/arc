import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionStoreEntry } from "../../acp/runtime/session-meta.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";
import { createAcpSessionMeta, createAcpTestConfig } from "./test-fixtures/acp-runtime.js";

const mocks = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  runTurn: vi.fn(),
  hasRunningTurn: vi.fn(() => false),
  recordOperatorParticipation: vi.fn(async () => null),
}));

vi.mock("../../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    resolveSession: mocks.resolveSession,
    runTurn: mocks.runTurn,
    hasRunningTurn: mocks.hasRunningTurn,
    isSettingUpTurn: () => false,
    getObservabilitySnapshot: () => ({ turns: { queueDepth: 0 }, runtimeCache: { activeSessions: 0 } }),
  }),
}));

vi.mock("../../acp/harness-steer.js", () => ({
  steerIntoHarnessTurn: vi.fn(async () => "no-turn"),
}));

vi.mock("../../agents/tool-result-mask/harness-secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tool-result-mask/harness-secrets.js")>()),
  harnessSecretValues: async () => [],
}));

vi.mock("../../agents/harness-permissions/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness-permissions/index.js")>()),
  resolveAcpDispatchPolicyError: () => null,
  resolveAcpAgentPolicyError: () => null,
  harnessTurnOutsideRefusal: () => null,
  scheduledHarnessTurnRefusal: async () => null,
  harnessAgentUseRefusal: async () => null,
}));

vi.mock("../../acp/runtime/session-meta.js", () => ({
  readAcpSessionEntry: (): AcpSessionStoreEntry | null => null,
}));

vi.mock("../../infra/outbound/session-binding-service.js", () => ({
  getSessionBindingService: () => ({ listBySession: () => [] }),
}));

vi.mock("../../tts/tts.js", () => ({
  maybeApplyTtsToPayload: async ({ payload }: { payload: unknown }) => payload,
  resolveTtsConfig: () => ({ mode: "final" }),
}));

vi.mock("../../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: mocks.recordOperatorParticipation,
}));

const { tryDispatchAcpReply } = await import("./dispatch-acp.js");

function createDispatcher(): ReplyDispatcher {
  const counts = { tool: 0, block: 0, final: 0 };
  return {
    sendToolResult: vi.fn(() => true),
    sendBlockReply: vi.fn(() => true),
    sendFinalReply: vi.fn(() => true),
    waitForIdle: vi.fn(async () => {}),
    getQueuedCounts: vi.fn(() => counts),
    markComplete: vi.fn(),
  };
}

describe("tryDispatchAcpReply channel operator participation (T-1214)", () => {
  const sessionKey = "agent:codex-acp:telegram:direct:100001";
  const cfg: PlayerOneConfig = {
    ...createAcpTestConfig(),
    commands: { ownerAllowFrom: ["telegram:100001"] },
  };

  beforeEach(() => {
    mocks.resolveSession.mockReset();
    mocks.runTurn.mockReset();
    mocks.recordOperatorParticipation.mockClear();
    mocks.resolveSession.mockReturnValue({
      kind: "ready",
      sessionKey,
      meta: createAcpSessionMeta(),
    });
    mocks.runTurn.mockResolvedValue(undefined);
  });

  it("records participation for an owner Telegram DM dispatched to an ACP-bound session", async () => {
    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      SenderId: "100001",
      From: "telegram:100001",
      BodyForAgent: "hello harness",
      CommandAuthorized: true,
    });

    await tryDispatchAcpReply({
      ctx,
      cfg,
      dispatcher: createDispatcher(),
      runId: "run-1",
      sessionKey,
      inboundAudio: false,
      sessionTtsAuto: "off",
      ttsChannel: undefined,
      shouldRouteToOriginating: false,
      originatingChannel: undefined,
      originatingTo: undefined,
      shouldSendToolSummaries: false,
      bypassForCommand: false,
      recordProcessed: vi.fn(),
      markIdle: vi.fn(),
    });

    expect(mocks.runTurn).toHaveBeenCalledTimes(1);
    expect(mocks.recordOperatorParticipation).toHaveBeenCalledTimes(1);
    expect(mocks.recordOperatorParticipation).toHaveBeenCalledWith({
      sessionKey,
      agentId: "codex-acp",
    });
  });

  it("does NOT record participation for an outside contact or cron-event delivering to Telegram", async () => {
    const outsiderCtx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      SenderId: "200002",
      From: "telegram:200002",
      BodyForAgent: "outsider message",
      CommandAuthorized: false,
    });
    await tryDispatchAcpReply({
      ctx: outsiderCtx,
      cfg,
      dispatcher: createDispatcher(),
      runId: "run-2",
      sessionKey,
      inboundAudio: false,
      sessionTtsAuto: "off",
      ttsChannel: undefined,
      shouldRouteToOriginating: false,
      originatingChannel: undefined,
      originatingTo: undefined,
      shouldSendToolSummaries: false,
      bypassForCommand: false,
      recordProcessed: vi.fn(),
      markIdle: vi.fn(),
    });
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();

    const cronCtx = buildTestCtx({
      Provider: "cron-event",
      Surface: "cron-event",
      OriginatingChannel: "telegram",
      TrustedRunAuthority: "owner",
      BodyForAgent: "cron ping",
      CommandAuthorized: false,
    });
    await tryDispatchAcpReply({
      ctx: cronCtx,
      cfg,
      dispatcher: createDispatcher(),
      runId: "run-3",
      sessionKey,
      inboundAudio: false,
      sessionTtsAuto: "off",
      ttsChannel: undefined,
      shouldRouteToOriginating: false,
      originatingChannel: undefined,
      originatingTo: undefined,
      shouldSendToolSummaries: false,
      bypassForCommand: false,
      recordProcessed: vi.fn(),
      markIdle: vi.fn(),
    });
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();

    const outsideAppCtx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      SenderId: "100001",
      From: "telegram:100001",
      BodyForAgent: "outside app message",
      CommandAuthorized: false,
      SenderIsApp: true,
    });
    await tryDispatchAcpReply({
      ctx: outsideAppCtx,
      cfg,
      dispatcher: createDispatcher(),
      runId: "run-4",
      sessionKey,
      inboundAudio: false,
      sessionTtsAuto: "off",
      ttsChannel: undefined,
      shouldRouteToOriginating: false,
      originatingChannel: undefined,
      originatingTo: undefined,
      shouldSendToolSummaries: false,
      bypassForCommand: false,
      recordProcessed: vi.fn(),
      markIdle: vi.fn(),
    });
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";

/**
 * Typed `/subagents send`, `/subagents steer`, `/steer`, and `/tell` commands stamp the helper message
 * with the turn origin of the person who typed the command (and pass no inside origin from a group,
 * contact, or hosted chat). The `subagents` tool continues to stamp from its caller run's held origin.
 */

const hoisted = vi.hoisted(() => ({
  steerIntoHarnessTurn: vi.fn(),
  abortEmbeddedPiRun: vi.fn((_sessionId?: string) => true),
  callGateway: vi.fn(),
}));

vi.mock("../../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({}),
  };
});

vi.mock("../../../../extensions/discord/runtime-api.js", () => ({
  createDiscordGatewayPlugin: () => ({}),
}));

vi.mock("../../../acp/harness-steer.js", () => ({
  steerIntoHarnessTurn: hoisted.steerIntoHarnessTurn,
}));

vi.mock("../../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../agents/pi-embedded.js")>()),
  abortEmbeddedPiRun: hoisted.abortEmbeddedPiRun,
}));

vi.mock("../../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

vi.mock("../../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../sessions/session-origin.js")>()),
  readSessionOrigin: () => undefined,
  readSessionScheduledJobs: () => ({}),
  readSessionAgentCreated: () => false,
  readSessionSharedChat: () => false,
}));

vi.mock("../../../jobs/store/job-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../jobs/store/job-origin.js")>()),
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));

const {
  __testing: subagentControlTesting,
  sendControlledSubagentMessage,
  steerControlledSubagentRun,
} = await import("../../../agents/subagent-control.js");
const { addSubagentRunForTests, resetSubagentRegistryForTests } = await import("../../../agents/subagent-registry.js");
const { registerChannelChatOwnerCheck } = await import("../../../agents/tools/policy/inside-session.js");
const { turnOriginHasOwnerFlag } = await import("../../../agents/tools/policy/outside-turn-gate.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } =
  await import("../../../agents/turn-origin.js");
const { liftHaltFence } = await import("../../../agents/halt-fence.js");
const { handleSubagentsCommand } = await import("../commands-subagents.js");
const { buildCommandTestParams } = await import("../commands-spawn.test-harness.js");

const HELPER_KEY = "agent:worker:subagent:helper-1";
const HARNESS_HELPER_KEY = "agent:claude:acp:11111111-1111-1111-1111-111111111111";

const baseCfg = {
  session: { mainKey: "main", scope: "per-sender" },
} satisfies PlayerOneConfig;

function registerHelperRun(requesterSessionKey: string, childSessionKey = HELPER_KEY) {
  addSubagentRunForTests({
    runId: "run-helper-1",
    childSessionKey,
    requesterSessionKey,
    requesterDisplayKey: "main",
    controllerSessionKey: requesterSessionKey,
    task: "check status",
    label: "helper",
    cleanup: "keep",
    createdAt: 1,
    startedAt: 1,
  });
}

function captureAgentCallProvenance(): InputProvenance | undefined {
  const call = hoisted.callGateway.mock.calls
    .map((args) => args[0] as { method?: string; params?: { inputProvenance?: InputProvenance } })
    .find((entry) => entry?.method === "agent");
  return call?.params?.inputProvenance;
}

describe("typed /subagents send and steer turn origin", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests({ persist: false });
    resetRunTurnOriginsForTest();
    hoisted.steerIntoHarnessTurn.mockReset().mockResolvedValue("not-harness");
    hoisted.abortEmbeddedPiRun.mockClear();
    hoisted.callGateway.mockReset().mockImplementation(async (opts: { method?: string }) => {
      if (opts.method === "agent") {
        return { runId: "run-next-1" };
      }
      if (opts.method === "chat.history") {
        return { messages: [] };
      }
      return { status: "ok" };
    });
    subagentControlTesting.setDepsForTest({
      callGateway: hoisted.callGateway as never,
    });
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-1");
  });

  afterEach(() => {
    subagentControlTesting.setDepsForTest();
    resetSubagentRegistryForTests({ persist: false });
    resetRunTurnOriginsForTest();
    liftHaltFence(HELPER_KEY);
    liftHaltFence(HARNESS_HELPER_KEY);
  });

  it.each([
    { label: "/subagents send", commandText: "/subagents send 1 finish the check" },
    { label: "/subagents steer", commandText: "/subagents steer 1 focus on the tests" },
    { label: "/steer", commandText: "/steer 1 focus on the tests" },
    { label: "/tell", commandText: "/tell 1 focus on the tests" },
  ])("stamps operator origin for the operator's typed $label in an operator chat", async ({ commandText }) => {
    const requesterKey = "agent:main:main";
    registerHelperRun(requesterKey);

    const params = buildCommandTestParams(commandText, baseCfg, {
      Provider: "webchat",
      Surface: "webchat",
      OriginatingChannel: "webchat",
      SessionOwnerAuthority: true,
    });
    params.sessionKey = requesterKey;
    params.command.channel = "webchat";
    params.command.senderIsOwner = true;
    params.command.ownerAuthoritySource = "connection";

    const result = await handleSubagentsCommand(params, true);
    expect(result).not.toBeNull();

    const provenance = captureAgentCallProvenance();
    expect(provenance).toMatchObject({
      kind: "inter_session",
      sourceSessionKey: requesterKey,
      sourceTool: "subagents",
      origin: "operator",
    });

    const helperTurn = readTurnOrigin({
      sessionKey: HELPER_KEY,
      inputProvenance: provenance,
    });
    expect(helperTurn.origin).toBe("operator");
    expect(turnOriginHasOwnerFlag(helperTurn)).toBe(true);
  });

  it.each([
    { label: "send", commandText: "/subagents send 1 hello" },
    { label: "steer", commandText: "/subagents steer 1 hello" },
  ])("handles a channel direct chat $label when sender is not owner", async ({ commandText }) => {
    const contactKey = "agent:main:telegram:default:direct:contact-9";
    registerHelperRun(contactKey);

    const params = buildCommandTestParams(commandText, baseCfg, {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
    });
    params.sessionKey = contactKey;
    params.command.channel = "telegram";
    params.command.senderIsOwner = false;
    params.command.ownerAuthoritySource = "none";

    const result = await handleSubagentsCommand(params, true);
    expect(result?.shouldContinue).toBe(false);
    expect(result?.reply?.text).toContain("Only the owner can run /subagents here.");
    expect(hoisted.callGateway).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a group chat", requesterKey: "agent:main:telegram:default:group:-100555" },
    {
      label: "a contact's direct chat",
      requesterKey: "agent:main:telegram:default:direct:contact-9",
    },
  ])("passes no inside origin when the operator types send or steer in $label", async ({ requesterKey }) => {
    registerHelperRun(requesterKey);

    for (const commandText of ["/subagents send 1 hello", "/subagents steer 1 hello"]) {
      hoisted.callGateway.mockClear();
      const params = buildCommandTestParams(commandText, baseCfg, {
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
      });
      params.sessionKey = requesterKey;
      params.command.channel = "telegram";
      params.command.senderIsOwner = true;
      params.command.ownerAuthoritySource = "connection";

      const result = await handleSubagentsCommand(params, true);
      expect(result).not.toBeNull();

      const provenance = captureAgentCallProvenance();
      expect(provenance?.origin).toBeUndefined();

      const helperTurn = readTurnOrigin({
        sessionKey: HELPER_KEY,
        inputProvenance: provenance,
      });
      expect(turnOriginHasOwnerFlag(helperTurn)).toBe(false);
    }
  });

  it("carries the typed command's origin when steering a running coding harness", async () => {
    const requesterKey = "agent:main:main";
    registerHelperRun(requesterKey, HARNESS_HELPER_KEY);
    hoisted.steerIntoHarnessTurn.mockResolvedValue("injected");

    const params = buildCommandTestParams("/steer 1 keep going", baseCfg, {
      Provider: "webchat",
      Surface: "webchat",
      OriginatingChannel: "webchat",
      SessionOwnerAuthority: true,
    });
    params.sessionKey = requesterKey;
    params.command.channel = "webchat";
    params.command.senderIsOwner = true;
    params.command.ownerAuthoritySource = "connection";

    const result = await handleSubagentsCommand(params, true);
    expect(result?.reply?.text).toContain("steered helper (run run-help).");
    expect(hoisted.callGateway).not.toHaveBeenCalled();
    expect(hoisted.steerIntoHarnessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS_HELPER_KEY,
        inputProvenance: expect.objectContaining({
          kind: "inter_session",
          sourceSessionKey: requesterKey,
          origin: "operator",
        }),
      }),
    );
  });

  it("keeps reading callerRunId when the subagents tool acts without callerTurnOrigin", async () => {
    const leadKey = "agent:main:subagent:lead-1";
    const entry = {
      runId: "run-child-1",
      childSessionKey: HELPER_KEY,
      requesterSessionKey: leadKey,
      requesterDisplayKey: "lead",
      controllerSessionKey: leadKey,
      task: "work",
      label: "worker",
      cleanup: "keep" as const,
      createdAt: 1,
      startedAt: 1,
    };

    const releaseOp = holdRunTurnOrigin("run-lead-op", { origin: "operator", passedOn: true }, leadKey);
    try {
      await sendControlledSubagentMessage({
        cfg: baseCfg,
        controller: {
          controllerSessionKey: leadKey,
          callerSessionKey: leadKey,
          callerIsSubagent: true,
          controlScope: "children",
          callerRunId: "run-lead-op",
        },
        entry,
        message: "continue",
      });
      expect(captureAgentCallProvenance()?.origin).toBe("operator");
    } finally {
      releaseOp();
    }

    hoisted.callGateway.mockClear();
    const releaseContact = holdRunTurnOrigin("run-lead-contact", { origin: "direct", passedOn: true }, leadKey);
    try {
      await steerControlledSubagentRun({
        cfg: baseCfg,
        controller: {
          controllerSessionKey: leadKey,
          callerSessionKey: leadKey,
          callerIsSubagent: true,
          controlScope: "children",
          callerRunId: "run-lead-contact",
        },
        entry,
        message: "switch direction",
      });
      expect(captureAgentCallProvenance()?.origin).toBe("direct");
    } finally {
      releaseContact();
    }
  });
});

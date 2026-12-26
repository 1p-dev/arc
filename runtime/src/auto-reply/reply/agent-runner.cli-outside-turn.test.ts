/**
 * A chat whose model runs as a command-line program on this computer, through the chat's own reply path: a turn that
 * is not the owner's own never starts the program; the next ordinary model answers; with none left, the chat reads
 * one neutral sentence, and the owner alone reads why when the turn was his. The program is a stand-in that records
 * whether it was started.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

type Walk = (params: {
  provider: string;
  model: string;
  fallbacksOverride?: string[];
  run: (provider: string, model: string) => Promise<unknown>;
}) => Promise<{ result: unknown; provider: string; model: string }>;

const hoisted = vi.hoisted(() => ({
  spawn: vi.fn(),
  notifyOperator: vi.fn(async (_params: { message: string }) => undefined),
  embedded: vi.fn(),
  walk: undefined as Walk | undefined,
  principal: new Map<string, string>(),
  fallbackParams: [] as Array<{ primaryRefusedForTurn?: boolean }>,
}));

vi.mock("../../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.spawn(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));
vi.mock("../../channels/operator/registry.js", () => ({ notifyOperator: hoisted.notifyOperator }));
vi.mock("../../agents/bootstrap-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/bootstrap-files.js")>()),
  resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
}));
vi.mock("../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/pi-embedded.js")>()),
  runEmbeddedPiAgent: (params: unknown) => hoisted.embedded(params),
}));
vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: (agentId: string) => hoisted.principal.get(agentId) ?? "local",
}));
vi.mock("../../agents/agent-scope.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/agent-scope.js")>();
  return {
    ...actual,
    resolveRunModelFallbacksOverride: (params: Parameters<typeof actual.resolveRunModelFallbacksOverride>[0]) => {
      hoisted.fallbackParams.push({ primaryRefusedForTurn: params.primaryRefusedForTurn });
      return actual.resolveRunModelFallbacksOverride(params);
    },
  };
});
vi.mock("../../agents/model-fallback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-fallback.js")>();
  return {
    ...actual,
    // One candidate unless the test walks further: the chat's own command-line model, run as the walk runs it.
    runWithModelFallback: async (params: Parameters<Walk>[0]) =>
      hoisted.walk
        ? hoisted.walk(params)
        : { result: await params.run(params.provider, params.model), provider: params.provider, model: params.model },
  };
});
vi.mock("./queue.js", async () => {
  const actual = await vi.importActual<typeof import("./queue.js")>("./queue.js");
  return { ...actual, enqueueFollowupRun: vi.fn(), scheduleFollowupDrain: vi.fn() };
});

const { runReplyAgent } = await import("./agent-runner.js");
const { OUTSIDE_TURN_NO_ANSWER_MESSAGE, resetCliTurnNoticesForTest } = await import("../../agents/cli-owner-turn.js");

function exited(stdout: string) {
  return {
    runId: "managed",
    pid: 1,
    startedAtMs: 0,
    stdin: undefined,
    wait: async () => ({
      reason: "exit",
      exitCode: 0,
      exitSignal: null,
      durationMs: 1,
      stdout,
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    }),
    cancel: vi.fn(),
  };
}

function replyFor(
  run: Record<string, unknown>,
  sessionKey = "agent:main:telegram:direct:555",
  ctx: Partial<TemplateContext> = {},
  opts: { isSentry?: boolean; withoutChatKey?: boolean } = {},
) {
  const followupRun = {
    prompt: "hello",
    summaryLine: "hello",
    enqueuedAt: Date.now(),
    run: {
      sessionId: "session",
      sessionKey,
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      config: {},
      skillsSnapshot: {},
      provider: "claude-cli",
      model: "opus-4.5",
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
      ...run,
    },
  } as unknown as FollowupRun;
  return runReplyAgent({
    commandBody: "hello",
    followupRun,
    queueKey: sessionKey,
    ...(opts.withoutChatKey ? {} : { sessionKey }),
    resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
    shouldSteer: false,
    shouldFollowup: false,
    isActive: false,
    isStreaming: false,
    typing: createMockTypingController(),
    sessionCtx: {
      Provider: typeof run.messageProvider === "string" ? run.messageProvider : "webchat",
      OriginatingTo: "session:1",
      AccountId: "primary",
      MessageSid: "msg",
      ...ctx,
    } as unknown as TemplateContext,
    defaultModel: "claude-cli/opus-4.5",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
    ...(opts.isSentry ? { opts: { isSentry: true } } : {}),
  });
}

function textOf(result: unknown): string {
  const payload = Array.isArray(result) ? result[0] : result;
  return typeof (payload as { text?: unknown })?.text === "string" ? (payload as { text: string }).text : "";
}

const CONTACT = { messageProvider: "telegram", senderIsOwner: false };
const OWNER = { messageProvider: "webchat", senderIsOwner: true, ownerAuthoritySource: "connection" };

describe("a chat on a command-line model, through the reply path", () => {
  beforeEach(() => {
    hoisted.spawn.mockReset().mockImplementation(async () => exited("answered"));
    hoisted.notifyOperator.mockClear();
    hoisted.embedded.mockReset();
    hoisted.walk = undefined;
    hoisted.principal.clear();
    hoisted.fallbackParams.length = 0;
    resetCliTurnNoticesForTest();
  });

  it("does not start the program for a contact's turn, and with no model left the contact reads one neutral sentence", async () => {
    const result = await replyFor(CONTACT);
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
  });

  it("does not start the program for a turn from an API app", async () => {
    await replyFor(
      { inputProvenance: { kind: "external_user", origin: "api" }, senderIsOwner: false },
      "agent:main:api:app-1",
    );
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it("does not start the program for a contact on another installation", async () => {
    await replyFor({ inputProvenance: { kind: "remote_peer", origin: "remote" }, senderIsOwner: false });
    expect(hoisted.spawn).not.toHaveBeenCalled();
  });

  it("lets the next ordinary model in the walk answer a contact's turn, and the contact gets that answer", async () => {
    const walked: string[] = [];
    hoisted.walk = async (params) => {
      walked.push(`${params.provider}/${params.model}`);
      try {
        return {
          result: await params.run(params.provider, params.model),
          provider: params.provider,
          model: params.model,
        };
      } catch {
        walked.push("anthropic/api-model");
        return { result: await params.run("anthropic", "api-model"), provider: "anthropic", model: "api-model" };
      }
    };
    hoisted.embedded.mockResolvedValue({
      payloads: [{ text: "answered by an ordinary model" }],
      meta: { durationMs: 1 },
    });
    const result = await replyFor(CONTACT);
    expect(walked).toEqual(["claude-cli/opus-4.5", "anthropic/api-model"]);
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toBe("answered by an ordinary model");
  });

  it("gives a contact only the neutral sentence when the model that takes over fails in its reply", async () => {
    hoisted.walk = async (params) => {
      try {
        return {
          result: await params.run(params.provider, params.model),
          provider: params.provider,
          model: params.model,
        };
      } catch {
        return { result: await params.run("anthropic", "api-model"), provider: "anthropic", model: "api-model" };
      }
    };
    hoisted.embedded.mockResolvedValue({
      payloads: [{ text: "⚠️ anthropic/api-model: 429 rate limited", isError: true }],
      meta: { durationMs: 1, stopReason: "error", error: { kind: "retry_limit", message: "429 rate limited" } },
    });
    const result = await replyFor(CONTACT);
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
  });

  it("starts the program for the owner's own turn", async () => {
    const result = await replyFor(OWNER, "agent:main:main");
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    expect(textOf(result)).toContain("answered");
  });

  it("starts the program for the owner in an old dashboard chat whose row records no origin", async () => {
    await replyFor(OWNER, "agent:main:dashboard:3f1d9c2e-8a7b-4c55-9e0a-1b2c3d4e5f60");
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });

  const GROUP = "agent:main:telegram:group:-1001";
  const OWNER_IN_GROUP = { messageProvider: "telegram", senderIsOwner: true, ownerAuthoritySource: "channel" };

  it("starts the program for the owner's own message in a group when the turn holds only his words", async () => {
    await replyFor(OWNER_IN_GROUP, GROUP, { ChatType: "group" });
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });

  it("gives the program in a group none of what others can write: no title, members or labels, only the owner's own group instructions", async () => {
    await replyFor({ ...OWNER_IN_GROUP, extraSystemPrompt: "Group: Family Chat. Members: Bea, Cal." }, GROUP, {
      ChatType: "group",
      GroupSubject: "Family Chat",
      GroupSystemPrompt: "Answer in one line.",
    });
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
    const spawned = JSON.stringify(hoisted.spawn.mock.calls[0]?.[0] ?? {});
    expect(spawned).not.toContain("Family Chat");
    expect(spawned).not.toContain("Bea");
    expect(spawned).toContain("Answer in one line.");
  });

  it.each([
    ["a channel whose inbound code is not checked", "slack", {}],
    ["a field this code does not know", "telegram", { SomeNewChannelField: "a forwarded note" }],
  ])("does not start the program for the owner's message in a group from %s", async (_, provider, ctx) => {
    const result = await replyFor({ ...OWNER_IN_GROUP, messageProvider: provider }, GROUP, {
      ChatType: "group",
      ...ctx,
    } as Partial<TemplateContext>);
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
  });

  it.each([
    ["recent group messages", { InboundHistory: [{ sender: "Bea", body: "hi all", timestamp: 1 }] }],
    ["forwarded files", { ForwardedFromId: "42", MediaPaths: ["/tmp/forwarded.pdf"] }],
    ["a quoted message", { ReplyToBody: "what Bea wrote", ReplyToSender: "Bea" }],
    ["a forwarded message", { ForwardedFrom: "Bea" }],
    ["a thread it continues", { ThreadHistoryBody: "earlier thread" }],
    ["added outside context", { UntrustedContext: ["a pasted page"] }],
  ])(
    "does not start the program for the owner's message in a group with %s; the group reads the neutral sentence and he alone reads why",
    async (_, ctx) => {
      const result = await replyFor(OWNER_IN_GROUP, GROUP, { ChatType: "group", ...ctx } as Partial<TemplateContext>);
      expect(hoisted.spawn).not.toHaveBeenCalled();
      expect(textOf(result)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
      await vi.waitFor(() =>
        expect(hoisted.notifyOperator.mock.calls.some(([call]) => call.message.startsWith("Your message in"))).toBe(
          true,
        ),
      );
    },
  );

  it.each([
    ["the run's own key", GROUP],
    ["the message's chat type alone", "agent:main:main"],
  ])("judges a group by %s when the caller names no chat", async (_, runKey) => {
    const group = { ChatType: "group", InboundHistory: [{ sender: "Bea", body: "hi", timestamp: 1 }] };
    const result = await replyFor(OWNER_IN_GROUP, runKey, group as Partial<TemplateContext>, { withoutChatKey: true });
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
  });

  it("tells the owner why at most once a day for each agent and reason, and never for a heartbeat", async () => {
    const withHistory = { ChatType: "group", InboundHistory: [{ sender: "Bea", body: "hi", timestamp: 1 }] };
    await replyFor(OWNER_IN_GROUP, GROUP, withHistory as Partial<TemplateContext>);
    await replyFor(OWNER_IN_GROUP, GROUP, withHistory as Partial<TemplateContext>);
    await vi.waitFor(() =>
      expect(
        hoisted.notifyOperator.mock.calls.filter(([call]) => call.message.startsWith("Your message in")),
      ).toHaveLength(1),
    );
    resetCliTurnNoticesForTest();
    hoisted.notifyOperator.mockClear();
    await replyFor(OWNER_IN_GROUP, GROUP, withHistory as Partial<TemplateContext>, { isSentry: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hoisted.notifyOperator.mock.calls.some(([call]) => call.message.startsWith("Your message in"))).toBe(false);
  });

  it("asks the walk to try the owner's list from its start only when the chosen command-line model is refused", async () => {
    await replyFor(CONTACT);
    expect(hoisted.fallbackParams.at(-1)?.primaryRefusedForTurn).toBe(true);
    hoisted.fallbackParams.length = 0;
    await replyFor(OWNER, "agent:main:main");
    expect(hoisted.fallbackParams.at(-1)?.primaryRefusedForTurn).toBeUndefined();
    hoisted.fallbackParams.length = 0;
    await replyFor({ ...CONTACT, provider: "anthropic", model: "claude-opus" });
    expect(hoisted.fallbackParams.at(-1)?.primaryRefusedForTurn).toBeUndefined();
  });

  it("does not start the program for the owner's own turn in a sandboxed chat; a visitor there reads only the neutral sentence", async () => {
    hoisted.principal.set("sandy", "sandboxed");
    const config = { agents: { list: [{ id: "sandy", sandbox: { mode: "all" } }] } };
    const owner = await replyFor({ ...OWNER, agentId: "sandy", config }, "agent:sandy:main");
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(owner)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    await vi.waitFor(() =>
      expect(hoisted.notifyOperator.mock.calls.some(([call]) => call.message.startsWith("Your message in"))).toBe(true),
    );
    hoisted.notifyOperator.mockClear();
    const visitor = await replyFor({ ...CONTACT, agentId: "sandy", config }, "agent:sandy:telegram:direct:777");
    expect(textOf(visitor)).toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(JSON.stringify(visitor)).not.toMatch(/claude|cli|opus|sandbox|account|setting/i);
    expect(hoisted.notifyOperator.mock.calls.some(([call]) => call.message.startsWith("Your message in"))).toBe(false);
  });

  it("leaves a failure with no command-line model in it as it reads today, in a sandboxed agent's chat too", async () => {
    hoisted.principal.set("sandy", "sandboxed");
    const config = { agents: { list: [{ id: "sandy", sandbox: { mode: "all" } }] } };
    hoisted.embedded.mockRejectedValue(new Error("upstream exploded"));
    const result = await replyFor(
      { ...OWNER, agentId: "sandy", config, provider: "anthropic", model: "claude-opus" },
      "agent:sandy:main",
    );
    expect(hoisted.spawn).not.toHaveBeenCalled();
    expect(textOf(result)).not.toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(textOf(result)).toMatch(/upstream exploded/);
    expect(hoisted.notifyOperator.mock.calls.some(([call]) => call.message.startsWith("Your message in"))).toBe(false);
  });

  it("keeps the detailed failure for the owner's own turn when nothing answers", async () => {
    hoisted.spawn.mockRejectedValue(new Error("spawn claude ENOENT"));
    const result = await replyFor(OWNER, "agent:main:main");
    expect(textOf(result)).not.toBe(OUTSIDE_TURN_NO_ANSWER_MESSAGE);
    expect(textOf(result)).toMatch(/ENOENT/);
  });
});

/**
 * A refused command on the dashboard says so.
 *
 * The int-7 probe of mai sent `/model player-one-dev-fake/tool-128k` over `chat.send`
 * from a write-scoped connection. The RPC answered
 * `{"runId":...,"status":"started"}` and then nothing happened: no assistant
 * reply, no refusal, and `providerOverride`/`modelOverride` still null
 * (`.local/next-stage/mai-probe-int7.md`, abnormality 4). The refusal itself was
 * correct -- that tenant configures `commands.ownerAllowFrom`, so `requireOwner`
 * is on -- but a caller told its turn started cannot tell a refusal from a hang.
 *
 * A shared room keeps its silence: an unauthorised sender in a group is not owed
 * an explanation, and a refusal there is noise the room did not ask for.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPreparedReply } from "./get-reply-run.js";

vi.mock("../../agents/auth-profiles/session-override.js", () => ({
  resolveSessionAuthProfileOverride: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../agents/pi-embedded.runtime.js", () => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
  resolveEmbeddedSessionLane: vi.fn().mockReturnValue("session:session-key"),
}));

vi.mock("../../config/sessions/group.js", () => ({
  resolveGroupSessionKey: vi.fn().mockReturnValue(undefined),
}));

vi.mock("../../config/sessions/paths.js", () => ({
  resolveSessionFilePath: vi.fn().mockReturnValue("/tmp/session.jsonl"),
  resolveSessionFilePathOptions: vi.fn().mockReturnValue({}),
}));

vi.mock("../../config/sessions/store.js", () => ({
  updateSessionStore: vi.fn(),
  upsertSessionStoreEntry: vi.fn(async () => {}),
}));

vi.mock("../../globals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../globals.js")>()),
  logVerbose: vi.fn(),
}));

vi.mock("../../process/command-queue.js", () => ({
  clearCommandLane: vi.fn().mockReturnValue(0),
  getQueueSize: vi.fn().mockReturnValue(0),
  isCommandLaneCancelled: vi.fn().mockReturnValue(false),
}));

vi.mock("../../routing/session-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../routing/session-key.js")>()),
  normalizeMainKey: vi.fn().mockReturnValue("main"),
  normalizeAgentId: vi.fn((id?: string) => id ?? "default"),
}));

vi.mock("../../utils/provider-utils.js", () => ({
  isReasoningTagProvider: vi.fn().mockReturnValue(false),
}));

vi.mock("../command-detection.js", () => ({
  hasControlCommand: vi.fn().mockReturnValue(true),
}));

vi.mock("./agent-runner.runtime.js", () => ({
  runReplyAgent: vi.fn().mockResolvedValue({ text: "ok" }),
}));

vi.mock("./body.js", () => ({
  applySessionHints: vi.fn().mockImplementation(async ({ baseBody }) => baseBody),
}));

vi.mock("./groups.js", () => ({
  buildGroupIntro: vi.fn().mockReturnValue(""),
  buildGroupChatContext: vi.fn().mockReturnValue(""),
}));

vi.mock("./inbound-meta.js", () => ({
  buildInboundMetaSystemPrompt: vi.fn().mockReturnValue(""),
  buildInboundUserContextPrefix: vi.fn().mockReturnValue(""),
}));

vi.mock("./queue/settings.js", () => ({
  resolveQueueSettings: vi.fn().mockReturnValue({ mode: "followup" }),
}));

vi.mock("./route-reply.runtime.js", () => ({
  routeReply: vi.fn(),
}));

vi.mock("./session-updates.runtime.js", () => ({
  ensureSkillSnapshot: vi.fn().mockImplementation(async ({ sessionEntry, systemSent }) => ({
    sessionEntry,
    systemSent,
    skillsSnapshot: undefined,
  })),
}));

vi.mock("./session-system-events.js", () => ({
  drainSystemEventsEntry: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./typing-mode.js", () => ({
  resolveTypingMode: vi.fn().mockReturnValue("off"),
}));

import { runReplyAgent } from "./agent-runner.runtime.js";

const MODEL_COMMAND = "/model player-one-dev-fake/tool-128k";

function baseParams(
  overrides: Partial<Parameters<typeof runPreparedReply>[0]> = {},
): Parameters<typeof runPreparedReply>[0] {
  return {
    ctx: {
      Body: MODEL_COMMAND,
      RawBody: MODEL_COMMAND,
      CommandBody: MODEL_COMMAND,
      Provider: "webchat",
      OriginatingChannel: "webchat",
      ChatType: "direct",
    },
    sessionCtx: {
      Body: MODEL_COMMAND,
      BodyStripped: MODEL_COMMAND,
      Provider: "webchat",
      ChatType: "direct",
      OriginatingChannel: "webchat",
    },
    cfg: { session: {}, channels: {}, agents: { defaults: {} } },
    agentId: "default",
    agentDir: "/tmp/agent",
    agentCfg: {},
    sessionCfg: {},
    commandAuthorized: true,
    command: {
      isAuthorizedSender: false,
      commandBodyNormalized: MODEL_COMMAND,
      abortKey: "session-key",
      ownerList: [],
      senderIsOwner: false,
      senderId: "webchat-ui",
    } as never,
    commandSource: "",
    allowTextCommands: true,
    directives: {
      hasThinkDirective: false,
      thinkLevel: undefined,
    } as never,
    defaultActivation: "always",
    resolvedThinkLevel: "high",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolvedElevatedLevel: "off",
    elevatedEnabled: false,
    elevatedAllowed: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    modelState: {
      resolveDefaultThinkingLevel: async () => "medium",
    } as never,
    provider: "anthropic",
    model: "claude-opus-4-1",
    typing: {
      onReplyStart: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
    } as never,
    defaultModel: "claude-opus-4-1",
    timeoutMs: 30_000,
    isNewSession: true,
    systemSent: true,
    sessionKey: "session-key",
    workspaceDir: "/tmp/workspace",
    abortedLastRun: false,
    ...overrides,
  };
}

describe("an unauthorised command on the internal channel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("answers with a named refusal instead of nothing", async () => {
    const result = await runPreparedReply(baseParams());

    expect(result).toEqual({
      text:
        "/model was not run: this sender is not authorised to run commands on this instance, " +
        "so nothing was changed. Ask the instance owner to run it.",
    });
    // Refused means refused: no agent run, and nothing applied.
    expect(runReplyAgent).not.toHaveBeenCalled();
  });

  it("names the command it refused, and echoes nothing else back", async () => {
    const result = await runPreparedReply(
      baseParams({
        ctx: {
          Body: "/compact",
          RawBody: "/compact",
          CommandBody: "/compact",
          Provider: "webchat",
          ChatType: "direct",
        },
        sessionCtx: { Body: "/compact", BodyStripped: "/compact", Provider: "webchat", ChatType: "direct" },
        command: {
          isAuthorizedSender: false,
          commandBodyNormalized: "/compact",
          abortKey: "session-key",
          ownerList: [],
          senderIsOwner: false,
        } as never,
      }),
    );

    expect((result as { text: string }).text).toContain("/compact was not run");
    expect((result as { text: string }).text).not.toContain("player-one-dev-fake");
  });

  it("stays silent on a shared channel", async () => {
    const result = await runPreparedReply(
      baseParams({
        ctx: {
          Body: MODEL_COMMAND,
          RawBody: MODEL_COMMAND,
          CommandBody: MODEL_COMMAND,
          Provider: "telegram",
          OriginatingChannel: "telegram",
          ChatType: "group",
        },
        sessionCtx: {
          Body: MODEL_COMMAND,
          BodyStripped: MODEL_COMMAND,
          Provider: "telegram",
          ChatType: "group",
          OriginatingChannel: "telegram",
        },
      }),
    );

    expect(result).toBeUndefined();
    expect(runReplyAgent).not.toHaveBeenCalled();
  });

  it("leaves an authorised command to run as before", async () => {
    const result = await runPreparedReply(
      baseParams({
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: MODEL_COMMAND,
          abortKey: "session-key",
          ownerList: [],
          senderIsOwner: true,
        } as never,
      }),
    );

    expect(result).toEqual({ text: "ok" });
  });
});

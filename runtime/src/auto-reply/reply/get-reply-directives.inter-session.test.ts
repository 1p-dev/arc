import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";

vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/model-catalog.js")>()),
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-test-opus-d", name: "Claude Opus 4.5", provider: "anthropic" },
    { id: "gpt-6.2-sol", name: "GPT 6.2 Sol", provider: "openai" },
    { id: "gpt-small", name: "GPT Small", provider: "openai" },
  ]),
}));

const { resolveCommandAuthorization } = await import("../command-auth.js");
const { handleCommands } = await import("./commands-core.js");
const { resolveReplyDirectives } = await import("./get-reply-directives.js");
const { handleInlineActions } = await import("./get-reply-inline-actions.js");
import type { MsgContext, TemplateContext } from "../templating.js";
import type { TypingController } from "./typing.js";

const SMOKING_GUN =
  "To use it for this chat, pick it with /model openai/gpt-6.2-sol@openai:default. To let Arc use it automatically, switch Chat on under Admin → Accounts.";

const ALL_INLINE_DIRECTIVES =
  "Relayed report: /model openai/gpt-6.2-sol@openai:default /think high /fast on /verbose on /elevated on /reasoning on";

function createTyping(): TypingController {
  return {
    onReplyStart: vi.fn().mockResolvedValue(undefined),
    startTypingLoop: vi.fn().mockResolvedValue(undefined),
    startTypingOnText: vi.fn().mockResolvedValue(undefined),
    refreshTypingTtl: vi.fn(),
    isActive: vi.fn().mockReturnValue(false),
    markRunComplete: vi.fn(),
    markDispatchIdle: vi.fn(),
    cleanup: vi.fn(),
  };
}

function makeConfig(): PlayerOneConfig {
  return {
    commands: {
      ownerAllowFrom: ["*"],
      allowFrom: { "*": ["*"] },
    },
    agents: {
      defaults: {
        models: {
          "anthropic/claude-test-opus-d": {},
          "openai/gpt-6.2-sol": {},
          "openai/gpt-small": {},
        },
      },
    },
  } as PlayerOneConfig;
}

function makeCtx(body: string, overrides: Partial<MsgContext> = {}): MsgContext {
  return {
    Body: body,
    BodyForAgent: body,
    BodyForCommands: body,
    RawBody: body,
    CommandBody: body,
    Provider: "webchat",
    Surface: "webchat",
    ChatType: "direct",
    CommandAuthorized: true,
    GatewayClientScopes: ["operator.admin", "operator.write"],
    SessionKey: "agent:main:main",
    ...overrides,
  };
}

async function runResolveDirectives(
  ctx: MsgContext,
  opts?: { isSentry?: boolean },
  initialEntry: Partial<SessionEntry> = {},
) {
  const cfg = makeConfig();
  const sessionEntry: SessionEntry = {
    sessionId: "sess-t1205",
    updatedAt: Date.now(),
    providerOverride: "anthropic",
    modelOverride: "claude-test-opus-d",
    ...initialEntry,
  };
  const sessionStore: Record<string, SessionEntry> = { "agent:main:main": sessionEntry };
  const sessionCtx: TemplateContext = { ...ctx, BodyStripped: ctx.Body };
  const result = await resolveReplyDirectives({
    ctx,
    cfg,
    agentId: "main",
    agentDir: "/tmp/agent-t1205",
    workspaceDir: "/tmp/workspace-t1205",
    agentCfg: cfg.agents?.defaults,
    sessionCtx,
    sessionEntry,
    sessionStore,
    sessionKey: "agent:main:main",
    sessionScope: "per-sender",
    groupResolution: undefined,
    isGroup: false,
    triggerBodyNormalized: (ctx.CommandBody ?? ctx.Body ?? "").trim(),
    commandAuthorized: ctx.CommandAuthorized ?? true,
    defaultProvider: "anthropic",
    defaultModel: "claude-test-opus-d",
    aliasIndex: { byAlias: new Map(), byKey: new Map() },
    provider: "anthropic",
    model: "claude-test-opus-d",
    hasResolvedSentryModelOverride: false,
    typing: createTyping(),
    opts,
  });
  return { result, sessionEntry, sessionCtx };
}

describe("the account saved for the chat", () => {
  it.each([
    ["an ordinary message clears one that isn't stored any more", "What changed?", undefined],
    ["a side question leaves it", "/btw what changed?", "anthropic:gone"],
  ])("%s", async (_label, text, kept) => {
    const { sessionEntry } = await runResolveDirectives(makeCtx(text), undefined, {
      authProfileOverride: "anthropic:gone",
      authProfileOverrideSource: "user",
    });
    expect(sessionEntry.authProfileOverride).toBe(kept);
  });
});

describe("auto-reply directives and slash commands on non-external_user turns (T-1205)", () => {
  it.each([
    [
      "inter_session mid-sentence /model prose",
      SMOKING_GUN,
      {
        InputProvenance: {
          kind: "inter_session" as const,
          sourceSessionKey: "agent:main:subagent:launcher",
          sourceTool: "teammate",
          origin: "operator" as const,
        },
      },
      undefined,
    ],
    [
      "inter_session standalone line-start /model",
      "/model openai/gpt-6.2-sol@openai:default",
      {
        InputProvenance: {
          kind: "inter_session" as const,
          sourceSessionKey: "agent:main:subagent:launcher",
          sourceTool: "teammate",
          origin: "operator" as const,
        },
      },
      undefined,
    ],
    [
      "inter_session with all inline directives",
      ALL_INLINE_DIRECTIVES,
      {
        InputProvenance: {
          kind: "inter_session" as const,
          sourceSessionKey: "agent:main:subagent:launcher",
          sourceTool: "teammate",
          origin: "operator" as const,
        },
      },
      undefined,
    ],
    [
      "inter_session standalone /think high",
      "/think high",
      {
        InputProvenance: {
          kind: "inter_session" as const,
          sourceSessionKey: "agent:main:subagent:launcher",
          sourceTool: "teammate",
          origin: "operator" as const,
        },
      },
      undefined,
    ],
    [
      "internal_system mid-sentence /model prose",
      SMOKING_GUN,
      {
        InputProvenance: {
          kind: "internal_system" as const,
          sourceTool: "timer",
          origin: "operator" as const,
        },
      },
      undefined,
    ],
    [
      "internal_system standalone /fast on",
      "/fast on",
      {
        InputProvenance: {
          kind: "internal_system" as const,
          sourceTool: "timer",
          origin: "operator" as const,
        },
      },
      undefined,
    ],
    [
      "cron-event turn with TrustedRunAuthority=owner",
      "/model openai/gpt-6.2-sol@openai:default",
      {
        Provider: "cron-event",
        Surface: "cron-event",
        TrustedRunAuthority: "owner" as const,
      },
      { isSentry: true },
    ],
    [
      "heartbeat sentry turn",
      ALL_INLINE_DIRECTIVES,
      {
        Provider: "heartbeat",
        Surface: "heartbeat",
      },
      { isSentry: true },
    ],
  ])("never parses, strips, or applies directives for %s", async (_label, body, ctxOverrides, opts) => {
    const ctx = makeCtx(body, ctxOverrides);
    const { result, sessionEntry, sessionCtx } = await runResolveDirectives(ctx, opts, { thinkingLevel: "low" });

    expect(result.kind).toBe("continue");
    if (result.kind !== "continue") {
      return;
    }
    expect(result.result.allowTextCommands).toBe(false);
    expect(result.result.command.isAuthorizedSender).toBe(false);
    expect(result.result.directives.hasModelDirective).toBe(false);
    expect(result.result.directives.hasThinkDirective).toBe(false);
    expect(result.result.directives.hasFastDirective).toBe(false);
    expect(result.result.directives.hasVerboseDirective).toBe(false);
    expect(result.result.directives.hasElevatedDirective).toBe(false);
    expect(result.result.directives.hasReasoningDirective).toBe(false);
    expect(result.result.directives.hasStatusDirective).toBe(false);
    expect(result.result.directives.hasExecDirective).toBe(false);
    expect(result.result.directives.hasQueueDirective).toBe(false);
    expect(result.result.resolvedThinkLevel).toBe("low");
    expect(result.result.resolvedFastMode).toBe(false);
    expect(result.result.resolvedVerboseLevel).toBeUndefined();
    expect(result.result.resolvedReasoningLevel).toBe("off");
    expect(result.result.provider).toBe("anthropic");
    expect(result.result.model).toBe("claude-test-opus-d");
    expect(sessionEntry.providerOverride).toBe("anthropic");
    expect(sessionEntry.modelOverride).toBe("claude-test-opus-d");
    expect(sessionEntry.authProfileOverride).toBeUndefined();
    expect(sessionEntry.thinkingLevel).toBe("low");
    expect(result.result.cleanedBody).toBe(body);
    expect(sessionCtx.Body).toBe(body);
    expect(sessionCtx.BodyForAgent).toBe(body);
    expect(sessionCtx.BodyStripped).toBe(body);
  });

  it("preserves cron-event senderIsOwner for tool policy while refusing command authorization", () => {
    const cfg = makeConfig();
    const ctx = makeCtx("/model openai/gpt-6.2-sol@openai:default", {
      Provider: "cron-event",
      Surface: "cron-event",
      TrustedRunAuthority: "owner",
    });
    const auth = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: true });
    expect(auth.senderIsOwner).toBe(true);
    expect(auth.isAuthorizedSender).toBe(false);
  });

  it("ignores standalone slash commands like /status and /help in handleInlineActions and handleCommands on inter_session turns", async () => {
    const cfg = makeConfig();
    const body = "/status";
    const ctx = makeCtx(body, {
      InputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:subagent:launcher",
        sourceTool: "teammate",
        origin: "operator",
      },
    });
    const { result, sessionEntry, sessionCtx } = await runResolveDirectives(ctx);
    expect(result.kind).toBe("continue");
    if (result.kind !== "continue") {
      return;
    }

    const inline = await handleInlineActions({
      ctx,
      sessionCtx,
      cfg,
      agentId: "main",
      sessionEntry,
      sessionStore: { "agent:main:main": sessionEntry },
      sessionKey: "agent:main:main",
      sessionScope: "per-sender",
      workspaceDir: "/tmp/workspace-t1205",
      isGroup: false,
      typing: createTyping(),
      allowTextCommands: result.result.allowTextCommands,
      inlineStatusRequested: result.result.inlineStatusRequested,
      command: result.result.command,
      skillCommands: result.result.skillCommands,
      directives: result.result.directives,
      cleanedBody: result.result.cleanedBody,
      elevatedEnabled: result.result.elevatedEnabled,
      elevatedAllowed: result.result.elevatedAllowed,
      elevatedFailures: result.result.elevatedFailures,
      defaultActivation: () => result.result.defaultActivation,
      resolvedThinkLevel: result.result.resolvedThinkLevel,
      resolvedVerboseLevel: result.result.resolvedVerboseLevel,
      resolvedReasoningLevel: result.result.resolvedReasoningLevel,
      resolvedElevatedLevel: result.result.resolvedElevatedLevel,
      resolveDefaultThinkingLevel: result.result.modelState.resolveDefaultThinkingLevel,
      provider: result.result.provider,
      model: result.result.model,
      contextTokens: result.result.contextTokens,
      directiveAck: result.result.directiveAck,
      abortedLastRun: false,
    });
    expect(inline.kind).toBe("continue");

    const directCommandResult = await handleCommands({
      ctx: sessionCtx,
      cfg,
      command: result.result.command,
      agentId: "main",
      directives: result.result.directives,
      elevated: { enabled: false, allowed: false, failures: [] },
      sessionEntry,
      sessionStore: { "agent:main:main": sessionEntry },
      sessionKey: "agent:main:main",
      sessionScope: "per-sender",
      workspaceDir: "/tmp/workspace-t1205",
      defaultGroupActivation: () => "always",
      resolvedThinkLevel: undefined,
      resolvedVerboseLevel: "off",
      resolvedReasoningLevel: "off",
      resolvedElevatedLevel: "off",
      resolveDefaultThinkingLevel: async () => undefined,
      provider: "anthropic",
      model: "claude-test-opus-d",
      contextTokens: 200_000,
      isGroup: false,
    });
    expect(directCommandResult).toEqual({ shouldContinue: true });
  });

  it("still allows authentic external_user operator /think and /model directives", async () => {
    const thinkCtx = makeCtx("/think high", {
      InputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    const thinkRes = await runResolveDirectives(thinkCtx);
    expect(thinkRes.result.kind).toBe("reply");
    expect(thinkRes.sessionEntry.thinkingLevel).toBe("high");

    const modelCtx = makeCtx("/model openai/gpt-small", {
      InputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    const modelRes = await runResolveDirectives(modelCtx);
    expect(modelRes.result.kind).toBe("reply");
    expect(modelRes.sessionEntry.providerOverride).toBe("openai");
    expect(modelRes.sessionEntry.modelOverride).toBe("gpt-small");
  });
});

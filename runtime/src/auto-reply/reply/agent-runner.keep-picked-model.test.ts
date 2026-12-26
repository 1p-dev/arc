import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSessionSelectionSnapshot, promoteSessionFallbackModel } from "../../agents/command/session-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions.js";
import { clearSessionStoreCacheForTest, loadSessionStore, updateSessionStoreEntry } from "../../config/sessions.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedPiAgentMock = vi.fn();
const runCliAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();

vi.mock("../../agents/model-fallback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-fallback.js")>();
  return {
    ...actual,
    runWithModelFallback: (params: {
      provider: string;
      model: string;
      run: (
        provider: string,
        model: string,
        options?: { fallbackTransition?: Record<string, unknown> },
      ) => Promise<unknown>;
    }) => runWithModelFallbackMock(params),
  };
});

vi.mock("../../agents/pi-embedded.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/pi-embedded.js")>("../../agents/pi-embedded.js");
  return {
    ...actual,
    queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
    runEmbeddedPiAgent: (params: unknown) => runEmbeddedPiAgentMock(params),
  };
});

vi.mock("../../agents/cli-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/cli-runner.js")>("../../agents/cli-runner.js");
  return {
    ...actual,
    runCliAgent: (params: unknown) => runCliAgentMock(params),
  };
});

import { runReplyAgent } from "./agent-runner.js";
import { createModelSelectionState } from "./model-selection.js";

function makeFollowupRun(overrides?: Partial<FollowupRun["run"]>): FollowupRun {
  return {
    prompt: "hello",
    summaryLine: "hello",
    enqueuedAt: Date.now(),
    run: {
      agentId: "main",
      agentDir: "/tmp/agent",
      sessionId: "session-keep-pin",
      sessionKey: "main",
      messageProvider: "telegram",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      sessionFile: "/tmp/session-keep-pin.jsonl",
      workspaceDir: "/tmp",
      config: {},
      skillsSnapshot: {},
      provider: "anthropic",
      model: "claude-opus",
      thinkLevel: "low",
      verboseLevel: "on",
      elevatedLevel: "off",
      bashElevated: {
        enabled: false,
        allowed: false,
        defaultLevel: "off",
      },
      timeoutMs: 5_000,
      blockReplyBreak: "message_end",
      ...overrides,
    },
  } as unknown as FollowupRun;
}

const sessionCtx = {
  Provider: "telegram",
  OriginatingTo: "chat",
  AccountId: "primary",
  MessageSid: "msg",
  Surface: "telegram",
} as unknown as TemplateContext;

const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;

function replyTexts(res: Awaited<ReturnType<typeof runReplyAgent>>): string[] {
  if (!res) {
    return [];
  }
  const list = Array.isArray(res) ? res : [res];
  return list.map((p) => p.text ?? "").filter(Boolean);
}

/** Session files in one folder share one store, so each gets a folder of its own. */
async function ownStorePath(tmpDir: string, name: string): Promise<string> {
  const dir = path.join(tmpDir, path.basename(name, ".json"));
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, name);
}

describe("runReplyAgent sticky fallback promotion preserves explicit model pins", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-reply-keep-pick-"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    clearSessionStoreCacheForTest();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    clearSessionStoreCacheForTest();
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  for (const durableReason of ["billing", "auth", "suspended", "model_not_found"] as const) {
    it(`keeps a person's picked model intact on a ${durableReason} fallback while reporting which model answered`, async () => {
      const storePath = await ownStorePath(tmpDir, `sessions-person-${durableReason}.json`);
      const sessionKey = "main";
      const sessionEntry: SessionEntry = {
        sessionId: "session-keep-pin",
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: "claude-opus",
      };
      await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
      const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

      const events: Array<Record<string, unknown>> = [];
      const unsub = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data?.phase === "fallback") {
          events.push(evt.data);
        }
      });

      runWithModelFallbackMock.mockImplementationOnce(
        async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
          result: await run("openai-codex", "gpt-5.2"),
          provider: "openai-codex",
          model: "gpt-5.2",
          attempts: [
            {
              provider: "anthropic",
              model: "claude-opus",
              error: `${durableReason} failure`,
              reason: durableReason,
              dispatched: true,
            },
          ],
        }),
      );
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "fallback answer" }],
        meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
      });

      try {
        const res = await runReplyAgent({
          commandBody: "hello",
          followupRun: makeFollowupRun({ pickedModel: true }),
          queueKey: sessionKey,
          resolvedQueue,
          shouldSteer: false,
          shouldFollowup: false,
          isActive: false,
          isStreaming: false,
          typing: createMockTypingController(),
          sessionCtx,
          sessionEntry,
          sessionStore,
          sessionKey,
          storePath,
          defaultModel: "anthropic/claude-opus",
          agentCfgContextTokens: 100_000,
          resolvedVerboseLevel: "on",
          isNewSession: false,
          blockStreamingEnabled: false,
          resolvedBlockStreamingBreak: "message_end",
          shouldInjectGroupIntro: false,
          typingMode: "instant",
        });

        expect(sessionStore[sessionKey]).toMatchObject({
          providerOverride: "anthropic",
          modelOverride: "claude-opus",
        });
        expect(sessionStore[sessionKey]?.modelPromotedFrom).toBeUndefined();
        const stored = loadSessionStore(storePath, "test")[sessionKey];
        expect(stored?.providerOverride).toBe("anthropic");
        expect(stored?.modelOverride).toBe("claude-opus");
        expect(stored?.modelPromotedFrom).toBeUndefined();
        expect(stored?.temporaryFallback).toMatchObject({
          active: true,
          pinnedModel: "anthropic/claude-opus",
          fallbackModel: "openai-codex/gpt-5.2",
        });

        // The chat still says which model answered, with promoted: false.
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          phase: "fallback",
          activeProvider: "openai-codex",
          activeModel: "gpt-5.2",
          promoted: false,
        });
        expect(replyTexts(res).join("\n")).toContain("openai-codex/gpt-5.2");
      } finally {
        unsub();
      }
    });
  }

  it("keeps an agent's picked model and modelInitiatedBy stamp intact on a durable fallback", async () => {
    const storePath = await ownStorePath(tmpDir, "sessions-agent-pick.json");
    const sessionKey = "main";
    const sessionEntry: SessionEntry = {
      sessionId: "session-keep-pin",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
      modelInitiatedBy: "agent",
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
        result: await run("openai-codex", "gpt-5.2"),
        provider: "openai-codex",
        model: "gpt-5.2",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus",
            error: "billing error",
            reason: "billing",
            dispatched: true,
          },
        ],
      }),
    );
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "fallback answer" }],
      meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun: makeFollowupRun({ pickedModel: true }),
      queueKey: sessionKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "on",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test")[sessionKey];
    expect(stored?.providerOverride).toBe("anthropic");
    expect(stored?.modelOverride).toBe("claude-opus");
    expect(stored?.modelInitiatedBy).toBe("agent");
    expect(stored?.modelPromotedFrom).toBeUndefined();
  });

  it("promotes a previously promoted fallback again when it fails durably on both reply and agent-command paths", async () => {
    // Reply path: row was previously promoted from A to B (`modelPromotedFrom` set).
    const replyStorePath = await ownStorePath(tmpDir, "sessions-promoted-twice-reply.json");
    const sessionKey = "main";
    const replyEntry: SessionEntry = {
      sessionId: "session-promoted-twice",
      updatedAt: Date.now(),
      providerOverride: "openai-codex",
      modelOverride: "gpt-5.2",
      modelPromotedFrom: "anthropic/claude-opus",
    };
    await fs.writeFile(replyStorePath, JSON.stringify({ [sessionKey]: replyEntry }, null, 2), "utf-8");
    const replyStore: Record<string, SessionEntry> = { [sessionKey]: replyEntry };

    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
        result: await run("google", "gemini-2.5-pro"),
        provider: "google",
        model: "gemini-2.5-pro",
        attempts: [
          {
            provider: "openai-codex",
            model: "gpt-5.2",
            error: "billing error",
            reason: "billing",
            dispatched: true,
          },
        ],
      }),
    );
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "second fallback answer" }],
      meta: { agentMeta: { provider: "google", model: "gemini-2.5-pro" } },
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun: makeFollowupRun({ provider: "openai-codex", model: "gpt-5.2", pickedModel: true }),
      queueKey: sessionKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      sessionEntry: replyEntry,
      sessionStore: replyStore,
      sessionKey,
      storePath: replyStorePath,
      defaultModel: "anthropic/claude-opus",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const storedReply = loadSessionStore(replyStorePath, "test")[sessionKey];
    expect(storedReply?.providerOverride).toBe("google");
    expect(storedReply?.modelOverride).toBe("gemini-2.5-pro");
    expect(storedReply?.modelPromotedFrom).toBe("openai-codex/gpt-5.2");

    // Agent command path (`promoteSessionFallbackModel`): same row moves from B to C.
    const cmdStorePath = await ownStorePath(tmpDir, "sessions-promoted-twice-cmd.json");
    const cmdEntry: SessionEntry = {
      sessionId: "session-promoted-twice-cmd",
      updatedAt: Date.now(),
      providerOverride: "openai-codex",
      modelOverride: "gpt-5.2",
      modelPromotedFrom: "anthropic/claude-opus",
    };
    await fs.writeFile(cmdStorePath, JSON.stringify({ [sessionKey]: cmdEntry }, null, 2), "utf-8");
    const cmdStore: Record<string, SessionEntry> = { [sessionKey]: cmdEntry };

    const cmdResult = await promoteSessionFallbackModel({
      sessionKey,
      storePath: cmdStorePath,
      sessionStore: cmdStore,
      expectedSelection: captureSessionSelectionSnapshot(cmdEntry),
      provider: "google",
      model: "gemini-2.5-pro",
      failedModel: "openai-codex/gpt-5.2",
    });
    expect(cmdResult.promoted).toBe(true);
    const storedCmd = loadSessionStore(cmdStorePath, "test")[sessionKey];
    expect(storedCmd?.providerOverride).toBe("google");
    expect(storedCmd?.modelOverride).toBe("gemini-2.5-pro");
    expect(storedCmd?.modelPromotedFrom).toBe("openai-codex/gpt-5.2");
  });

  it("preserves a model pick written to the store mid-turn instead of overwriting it with the fallback", async () => {
    const storePath = await ownStorePath(tmpDir, "sessions-mid-turn-pick.json");
    const sessionKey = "main";
    const sessionEntry: SessionEntry = {
      sessionId: "session-mid-turn",
      updatedAt: Date.now(),
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

    const events: Array<Record<string, unknown>> = [];
    const unsub = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && evt.data?.phase === "fallback") {
        events.push(evt.data);
      }
    });

    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
        result: await run("openai-codex", "gpt-5.2"),
        provider: "openai-codex",
        model: "gpt-5.2",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus",
            error: "billing error",
            reason: "billing",
            dispatched: true,
          },
        ],
      }),
    );
    runEmbeddedPiAgentMock.mockImplementationOnce(async () => {
      // Simulate a person or agent models-tool switch landing mid-turn.
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async () => ({
          providerOverride: "google",
          modelOverride: "gemini-2.5-pro",
        }),
      });
      return {
        payloads: [{ text: "fallback answer" }],
        meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
      };
    });

    try {
      await runReplyAgent({
        commandBody: "hello",
        followupRun: makeFollowupRun({ sessionId: "session-mid-turn" }),
        queueKey: sessionKey,
        resolvedQueue,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx,
        sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        defaultModel: "anthropic/claude-opus",
        agentCfgContextTokens: 100_000,
        resolvedVerboseLevel: "on",
        isNewSession: false,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        shouldInjectGroupIntro: false,
        typingMode: "instant",
      });

      const stored = loadSessionStore(storePath, "test")[sessionKey];
      expect(stored?.providerOverride).toBe("google");
      expect(stored?.modelOverride).toBe("gemini-2.5-pro");
      expect(stored?.modelPromotedFrom).toBeUndefined();
      expect(sessionStore[sessionKey]?.providerOverride).toBe("google");
      expect(sessionStore[sessionKey]?.modelOverride).toBe("gemini-2.5-pro");
      expect(events).toHaveLength(1);
      expect(events[0]?.promoted).toBe(false);
    } finally {
      unsub();
    }
  });

  it("keeps a thread without its own model unpinned when createModelSelectionState inherits its parent's real pick, but moves a thread whose parent is on a promoted fallback", async () => {
    // Case A: parent has a real pick -> createModelSelectionState sets inheritedPickedModel: true -> thread stays unpinned.
    const storePath = await ownStorePath(tmpDir, "sessions-thread-inherited-pick.json");
    const parentKey = "main";
    const threadKey = "main:thread:42";
    const parentEntry: SessionEntry = {
      sessionId: "session-parent",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
    };
    const threadEntry: SessionEntry = {
      sessionId: "session-thread-42",
      updatedAt: Date.now(),
    };
    await fs.writeFile(
      storePath,
      JSON.stringify({ [parentKey]: parentEntry, [threadKey]: threadEntry }, null, 2),
      "utf-8",
    );
    const sessionStore: Record<string, SessionEntry> = { [parentKey]: parentEntry, [threadKey]: threadEntry };

    const pickedState = await createModelSelectionState({
      cfg: {},
      agentCfg: undefined,
      sessionEntry: threadEntry,
      sessionStore,
      sessionKey: threadKey,
      parentSessionKey: parentKey,
      storePath,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus",
      provider: "anthropic",
      model: "claude-opus",
      hasModelDirective: false,
    });
    expect(pickedState.pinned).toBe(true);
    expect(pickedState.inheritedPickedModel).toBe(true);

    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
        result: await run("openai-codex", "gpt-5.2"),
        provider: "openai-codex",
        model: "gpt-5.2",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus",
            error: "billing error",
            reason: "billing",
            dispatched: true,
          },
        ],
      }),
    );
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "fallback answer" }],
      meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
    });

    await runReplyAgent({
      commandBody: "hello from thread",
      followupRun: makeFollowupRun({
        sessionId: "session-thread-42",
        sessionKey: threadKey,
        pickedModel: pickedState.pinned,
        inheritedPickedModel: pickedState.inheritedPickedModel,
      }),
      queueKey: threadKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      sessionEntry: threadEntry,
      sessionStore,
      sessionKey: threadKey,
      storePath,
      defaultModel: "anthropic/claude-opus",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const storedThread = loadSessionStore(storePath, "test")[threadKey];
    expect(storedThread?.providerOverride).toBeUndefined();
    expect(storedThread?.modelOverride).toBeUndefined();
    expect(storedThread?.modelPromotedFrom).toBeUndefined();

    // Case B: parent is on a promoted fallback (`modelPromotedFrom` set) -> inheritedPickedModel is unset -> thread moves to C.
    const promotedStorePath = await ownStorePath(tmpDir, "sessions-thread-parent-promoted.json");
    const promotedParentEntry: SessionEntry = {
      sessionId: "session-parent-promoted",
      updatedAt: Date.now(),
      providerOverride: "openai-codex",
      modelOverride: "gpt-5.2",
      modelPromotedFrom: "anthropic/claude-opus",
    };
    const promotedThreadEntry: SessionEntry = {
      sessionId: "session-thread-99",
      updatedAt: Date.now(),
    };
    const promotedThreadKey = "main:thread:99";
    await fs.writeFile(
      promotedStorePath,
      JSON.stringify({ [parentKey]: promotedParentEntry, [promotedThreadKey]: promotedThreadEntry }, null, 2),
      "utf-8",
    );
    const promotedSessionStore: Record<string, SessionEntry> = {
      [parentKey]: promotedParentEntry,
      [promotedThreadKey]: promotedThreadEntry,
    };

    const promotedState = await createModelSelectionState({
      cfg: {},
      agentCfg: undefined,
      sessionEntry: promotedThreadEntry,
      sessionStore: promotedSessionStore,
      sessionKey: promotedThreadKey,
      parentSessionKey: parentKey,
      storePath: promotedStorePath,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus",
      provider: "anthropic",
      model: "claude-opus",
      hasModelDirective: false,
    });
    expect(promotedState.pinned).toBe(true);
    expect(promotedState.inheritedPickedModel).toBeUndefined();

    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
        result: await run("google", "gemini-2.5-pro"),
        provider: "google",
        model: "gemini-2.5-pro",
        attempts: [
          {
            provider: "openai-codex",
            model: "gpt-5.2",
            error: "billing error",
            reason: "billing",
            dispatched: true,
          },
        ],
      }),
    );
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "second fallback answer" }],
      meta: { agentMeta: { provider: "google", model: "gemini-2.5-pro" } },
    });

    await runReplyAgent({
      commandBody: "hello from promoted-parent thread",
      followupRun: makeFollowupRun({
        sessionId: "session-thread-99",
        sessionKey: promotedThreadKey,
        provider: "openai-codex",
        model: "gpt-5.2",
        pickedModel: promotedState.pinned,
        inheritedPickedModel: promotedState.inheritedPickedModel,
      }),
      queueKey: promotedThreadKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      sessionEntry: promotedThreadEntry,
      sessionStore: promotedSessionStore,
      sessionKey: promotedThreadKey,
      storePath: promotedStorePath,
      defaultModel: "anthropic/claude-opus",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const storedPromotedThread = loadSessionStore(promotedStorePath, "test")[promotedThreadKey];
    expect(storedPromotedThread?.providerOverride).toBe("google");
    expect(storedPromotedThread?.modelOverride).toBe("gemini-2.5-pro");
    expect(storedPromotedThread?.modelPromotedFrom).toBe("openai-codex/gpt-5.2");
  });

  it.each([
    { source: "user" as const, saved: true, keeps: true },
    { source: "user" as const, saved: false, keeps: true },
    { source: "auto" as const, saved: true, keeps: false },
    { source: "auto" as const, saved: false, keeps: false },
  ])(
    "keeps an account picked for a chat with no model of its own, and moves off one Arc placed ($source, stored: $saved)",
    async ({ source, saved, keeps }) => {
      const storePath = await ownStorePath(tmpDir, `sessions-account-${source}-${saved}.json`);
      const sessionKey = "main";
      const sessionEntry: SessionEntry = {
        sessionId: "session-keep-pin",
        updatedAt: Date.now(),
        authProfileOverride: "anthropic:work",
        authProfileOverrideSource: source,
      };
      await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
      const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

      runWithModelFallbackMock.mockImplementationOnce(
        async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
          result: await run("openai-codex", "gpt-5.2"),
          provider: "openai-codex",
          model: "gpt-5.2",
          attempts: [
            {
              provider: "anthropic",
              model: "claude-opus",
              error: "billing error",
              reason: "billing",
              dispatched: true,
            },
          ],
        }),
      );
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "fallback answer" }],
        meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
      });

      await runReplyAgent({
        commandBody: "hello",
        followupRun: makeFollowupRun(),
        queueKey: sessionKey,
        resolvedQueue,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx,
        sessionEntry,
        sessionStore,
        sessionKey,
        ...(saved ? { storePath } : {}),
        defaultModel: "anthropic/claude-opus",
        agentCfgContextTokens: 100_000,
        resolvedVerboseLevel: "off",
        isNewSession: false,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        shouldInjectGroupIntro: false,
        typingMode: "instant",
      });

      const row = saved ? loadSessionStore(storePath, "test")[sessionKey] : sessionStore[sessionKey];
      expect(row?.authProfileOverride).toBe(keeps ? "anthropic:work" : undefined);
      expect(row?.modelOverride).toBe(keeps ? undefined : "gpt-5.2");
      expect(row?.modelPromotedFrom).toBe(keeps ? undefined : "anthropic/claude-opus");
    },
  );

  it("control: unpinned chat still promotes a durable fallback", async () => {
    const storePath = await ownStorePath(tmpDir, "sessions-unpinned.json");
    const sessionKey = "main";
    const sessionEntry: SessionEntry = {
      sessionId: "session-keep-pin",
      updatedAt: Date.now(),
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
        result: await run("openai-codex", "gpt-5.2"),
        provider: "openai-codex",
        model: "gpt-5.2",
        attempts: [
          {
            provider: "anthropic",
            model: "claude-opus",
            error: "billing error",
            reason: "billing",
            dispatched: true,
          },
        ],
      }),
    );
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "fallback answer" }],
      meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun: makeFollowupRun(),
      queueKey: sessionKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test")[sessionKey];
    expect(stored?.providerOverride).toBe("openai-codex");
    expect(stored?.modelOverride).toBe("gpt-5.2");
    expect(stored?.modelPromotedFrom).toBe("anthropic/claude-opus");
  });

  it("keeps the pick intact on a second turn while the pick is still failing, and clears once the pick recovers", async () => {
    const storePath = await ownStorePath(tmpDir, "sessions-tool-load-cont.json");
    const sessionKey = "main";
    const sessionEntry: SessionEntry = {
      sessionId: "session-keep-pin",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

    const lifecycleEvents: Array<Record<string, unknown>> = [];
    const unsub = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle" && (evt.data?.phase === "fallback" || evt.data?.phase === "fallback_cleared")) {
        lifecycleEvents.push(evt.data);
      }
    });

    try {
      // Turn 1: primary fails over billing; fallback answers.
      runWithModelFallbackMock.mockImplementationOnce(
        async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
          result: await run("openai-codex", "gpt-5.2"),
          provider: "openai-codex",
          model: "gpt-5.2",
          attempts: [
            {
              provider: "anthropic",
              model: "claude-opus",
              error: "billing error",
              reason: "billing",
              dispatched: true,
            },
          ],
        }),
      );
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "answered on fallback" }],
        meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
      });

      const firstReply = await runReplyAgent({
        commandBody: "first turn",
        followupRun: makeFollowupRun({ pickedModel: true }),
        queueKey: sessionKey,
        resolvedQueue,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx,
        sessionEntry: sessionStore[sessionKey],
        sessionStore,
        sessionKey,
        storePath,
        defaultModel: "anthropic/claude-opus",
        agentCfgContextTokens: 100_000,
        resolvedVerboseLevel: "on",
        isNewSession: false,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        shouldInjectGroupIntro: false,
        typingMode: "instant",
      });
      expect(runWithModelFallbackMock).toHaveBeenCalledTimes(1);
      expect(lifecycleEvents).toHaveLength(1);
      expect(replyTexts(firstReply).join("\n")).toContain("openai-codex/gpt-5.2");

      // Turn 2: continuation while picked model is still failing -> notice is NOT repeated, pin stays intact.
      runWithModelFallbackMock.mockImplementationOnce(
        async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
          result: await run("openai-codex", "gpt-5.2"),
          provider: "openai-codex",
          model: "gpt-5.2",
          attempts: [
            {
              provider: "anthropic",
              model: "claude-opus",
              error: "billing error",
              reason: "billing",
              dispatched: true,
            },
          ],
        }),
      );
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "continuation answer" }],
        meta: { agentMeta: { provider: "openai-codex", model: "gpt-5.2" } },
      });

      const secondReply = await runReplyAgent({
        commandBody: "continue",
        followupRun: makeFollowupRun({ pickedModel: true }),
        queueKey: sessionKey,
        resolvedQueue,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx,
        sessionEntry: sessionStore[sessionKey],
        sessionStore,
        sessionKey,
        storePath,
        defaultModel: "anthropic/claude-opus",
        agentCfgContextTokens: 100_000,
        resolvedVerboseLevel: "on",
        isNewSession: false,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        shouldInjectGroupIntro: false,
        typingMode: "instant",
      });
      expect(lifecycleEvents).toHaveLength(1);
      expect(replyTexts(secondReply).join("\n")).not.toContain("Model Fallback");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.modelOverride).toBe("claude-opus");

      // Turn 3: picked model recovers -> serves directly and clears fallback state.
      runWithModelFallbackMock.mockImplementationOnce(
        async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
          result: await run("anthropic", "claude-opus"),
          provider: "anthropic",
          model: "claude-opus",
          attempts: [],
        }),
      );
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "back on picked model" }],
        meta: { agentMeta: { provider: "anthropic", model: "claude-opus" } },
      });

      await runReplyAgent({
        commandBody: "hello again",
        followupRun: makeFollowupRun({ pickedModel: true }),
        queueKey: sessionKey,
        resolvedQueue,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx,
        sessionEntry: sessionStore[sessionKey],
        sessionStore,
        sessionKey,
        storePath,
        defaultModel: "anthropic/claude-opus",
        agentCfgContextTokens: 100_000,
        resolvedVerboseLevel: "on",
        isNewSession: false,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        shouldInjectGroupIntro: false,
        typingMode: "instant",
      });
      expect(lifecycleEvents).toHaveLength(2);
      expect(lifecycleEvents[1]?.phase).toBe("fallback_cleared");
      expect(loadSessionStore(storePath, "test")[sessionKey]?.temporaryFallback).toBeUndefined();
    } finally {
      unsub();
    }
  });
});

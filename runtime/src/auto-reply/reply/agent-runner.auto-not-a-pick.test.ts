import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSessionSelectionSnapshot, promoteSessionFallbackModel } from "../../agents/command/session-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { hasPickedSessionModelPin } from "../../agents/session-model-authority.js";
import type { SessionEntry } from "../../config/sessions.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../../config/sessions.js";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedPiAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();

vi.mock("../../agents/model-fallback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-fallback.js")>();
  return {
    ...actual,
    runWithModelFallback: (params: {
      provider: string;
      model: string;
      run: (provider: string, model: string) => Promise<unknown>;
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
      sessionId: "sess-auto-pin",
      sessionKey: "main",
      messageProvider: "telegram",
      sessionFile: "/tmp/sess-auto-pin.jsonl",
      workspaceDir: "/tmp",
      config: {},
      skillsSnapshot: {},
      provider: "anthropic",
      model: "claude-opus",
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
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

/** Session files in one folder share one store, so each gets a folder of its own. */
async function ownStorePath(tmpDir: string, name: string): Promise<string> {
  const dir = path.join(tmpDir, path.basename(name, ".json"));
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, name);
}

describe("Auto-chosen models are not treated as picks on durable fallback", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-auto-not-a-pick-"));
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

  it("distinguishes Auto choices from person and agent picks in hasPickedSessionModelPin", () => {
    expect(
      hasPickedSessionModelPin({
        providerOverride: "anthropic",
        modelOverride: "claude-opus",
        modelInitiatedBy: "auto",
      }),
    ).toBe(false);
    expect(
      hasPickedSessionModelPin({
        providerOverride: "anthropic",
        modelOverride: "claude-opus",
        modelPromotedFrom: "openai/gpt-5",
      }),
    ).toBe(false);
    expect(
      hasPickedSessionModelPin({
        providerOverride: "anthropic",
        modelOverride: "claude-opus",
        modelInitiatedBy: "agent",
      }),
    ).toBe(true);
    expect(
      hasPickedSessionModelPin({
        providerOverride: "anthropic",
        modelOverride: "claude-opus",
      }),
    ).toBe(true);
  });

  it("promotes a working fallback on both reply and agent-command paths when the chat model was chosen by Auto", async () => {
    const replyStorePath = await ownStorePath(tmpDir, "sessions-auto-reply.json");
    const sessionKey = "main";
    const autoReplyEntry: SessionEntry = {
      sessionId: "sess-auto-reply",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
      modelInitiatedBy: "auto",
      autoModelChoice: { via: "auto", model: "anthropic/claude-opus" },
    };
    await fs.writeFile(replyStorePath, JSON.stringify({ [sessionKey]: autoReplyEntry }, null, 2), "utf-8");
    const replyStore: Record<string, SessionEntry> = { [sessionKey]: autoReplyEntry };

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
      sessionEntry: autoReplyEntry,
      sessionStore: replyStore,
      sessionKey,
      storePath: replyStorePath,
      defaultModel: "anthropic/claude-opus",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "never",
    });

    const storedReply = loadSessionStore(replyStorePath, "test")[sessionKey];
    expect(storedReply?.providerOverride).toBe("openai-codex");
    expect(storedReply?.modelOverride).toBe("gpt-5.2");
    expect(storedReply?.modelPromotedFrom).toBe("anthropic/claude-opus");
    expect(storedReply?.modelInitiatedBy).toBeUndefined();
    expect(storedReply?.autoModelChoice).toBeUndefined();

    // Agent-command promotion path (`promoteSessionFallbackModel`).
    const cmdStorePath = await ownStorePath(tmpDir, "sessions-auto-cmd.json");
    const autoCmdEntry: SessionEntry = {
      sessionId: "sess-auto-cmd",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
      modelInitiatedBy: "auto",
      autoModelChoice: { via: "auto", model: "anthropic/claude-opus" },
    };
    await fs.writeFile(cmdStorePath, JSON.stringify({ [sessionKey]: autoCmdEntry }, null, 2), "utf-8");

    const cmdResult = await promoteSessionFallbackModel({
      sessionKey,
      storePath: cmdStorePath,
      expectedSelection: captureSessionSelectionSnapshot(autoCmdEntry),
      provider: "openai-codex",
      model: "gpt-5.2",
      failedModel: "anthropic/claude-opus",
    });
    expect(cmdResult.promoted).toBe(true);
    const storedCmd = loadSessionStore(cmdStorePath, "test")[sessionKey];
    expect(storedCmd?.providerOverride).toBe("openai-codex");
    expect(storedCmd?.modelOverride).toBe("gpt-5.2");
    expect(storedCmd?.modelPromotedFrom).toBe("anthropic/claude-opus");
    expect(storedCmd?.modelInitiatedBy).toBeUndefined();
    expect(storedCmd?.autoModelChoice).toBeUndefined();
  });

  it("controls: still keeps an agent's pick and a person's pick intact on durable fallback", async () => {
    for (const actor of ["agent", undefined] as const) {
      const storePath = await ownStorePath(tmpDir, `sessions-keep-${actor ?? "person"}.json`);
      const sessionKey = "main";
      const entry: SessionEntry = {
        sessionId: `sess-keep-${actor ?? "person"}`,
        updatedAt: Date.now(),
        providerOverride: "anthropic",
        modelOverride: "claude-opus",
        ...(actor ? { modelInitiatedBy: actor } : {}),
      };
      await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2), "utf-8");

      const res = await promoteSessionFallbackModel({
        sessionKey,
        storePath,
        expectedSelection: captureSessionSelectionSnapshot(entry),
        provider: "openai-codex",
        model: "gpt-5.2",
        failedModel: "anthropic/claude-opus",
      });
      expect(res.promoted).toBe(false);
      const stored = loadSessionStore(storePath, "test")[sessionKey];
      expect(stored?.providerOverride).toBe("anthropic");
      expect(stored?.modelOverride).toBe("claude-opus");
      expect(stored?.modelInitiatedBy).toBe(actor);
    }
  });

  it("lets a thread inheriting an Auto parent settle on a working fallback while keeping an agent-picked parent's thread intact", async () => {
    const storePath = await ownStorePath(tmpDir, "sessions-thread-auto.json");
    const autoParentKey = "agent:main:discord:auto-parent";
    const autoThreadKey = "agent:main:discord:auto-thread";
    const agentParentKey = "agent:main:discord:agent-parent";
    const agentThreadKey = "agent:main:discord:agent-thread";

    const autoParent: SessionEntry = {
      sessionId: "sess-auto-parent",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
      modelInitiatedBy: "auto",
    };
    const autoThread: SessionEntry = {
      sessionId: "sess-auto-thread",
      updatedAt: Date.now(),
    };
    const agentParent: SessionEntry = {
      sessionId: "sess-agent-parent",
      updatedAt: Date.now(),
      providerOverride: "anthropic",
      modelOverride: "claude-opus",
      modelInitiatedBy: "agent",
    };
    const agentThread: SessionEntry = {
      sessionId: "sess-agent-thread",
      updatedAt: Date.now(),
    };
    const storeMap: Record<string, SessionEntry> = {
      [autoParentKey]: autoParent,
      [autoThreadKey]: autoThread,
      [agentParentKey]: agentParent,
      [agentThreadKey]: agentThread,
    };
    await fs.writeFile(storePath, JSON.stringify(storeMap, null, 2), "utf-8");

    const autoThreadState = await createModelSelectionState({
      cfg: {},
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: autoThread,
      sessionStore: storeMap,
      sessionKey: autoThreadKey,
      parentSessionKey: autoParentKey,
      storePath,
      defaultProvider: "openai-codex",
      defaultModel: "gpt-5.2",
      provider: "openai-codex",
      model: "gpt-5.2",
      hasModelDirective: false,
    });
    expect(autoThreadState.inheritedPickedModel).toBeUndefined();

    const agentThreadState = await createModelSelectionState({
      cfg: {},
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: agentThread,
      sessionStore: storeMap,
      sessionKey: agentThreadKey,
      parentSessionKey: agentParentKey,
      storePath,
      defaultProvider: "openai-codex",
      defaultModel: "gpt-5.2",
      provider: "openai-codex",
      model: "gpt-5.2",
      hasModelDirective: false,
    });
    expect(agentThreadState.inheritedPickedModel).toBe(true);
  });
});

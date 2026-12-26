import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_STORE_VERSION } from "../../agents/auth-profiles/constants.js";
import { resolveSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { clearRuntimeAuthProfileStoreSnapshots, getAuthStoreLoadError } from "../../agents/auth-profiles/store.js";
import { captureSessionSelectionSnapshot, promoteSessionFallbackModel } from "../../agents/command/session-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";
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

function makeFollowupRun(agentDir: string): FollowupRun {
  return {
    prompt: "hello",
    summaryLine: "hello",
    enqueuedAt: Date.now(),
    run: {
      agentId: "main",
      agentDir,
      sessionId: "sess-unreadable",
      sessionKey: "main",
      messageProvider: "telegram",
      sessionFile: path.join(agentDir, "sess-unreadable.jsonl"),
      workspaceDir: agentDir,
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
    },
  } as unknown as FollowupRun;
}

const GOOD_STORE_JSON = `${JSON.stringify(
  {
    version: AUTH_STORE_VERSION,
    profiles: {
      "anthropic:work": {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-fixture", // secret-scan-ok: inert fixture
      },
    },
  },
  null,
  2,
)}\n`;

/**
 * Two picks of an account: alone, which every fallback leaves in place, and written in a model Auto chose
 * (`model@account`), which gives way to a fallback once the account can be checked.
 */
const PICKED_ACCOUNTS: Array<{ what: string; pick: Partial<SessionEntry>; givesWay: boolean }> = [
  {
    what: "alone",
    pick: { authProfileOverride: "anthropic:work", authProfileOverrideSource: "user" as const },
    givesWay: false,
  },
  {
    what: "in a model Auto chose",
    pick: {
      providerOverride: "anthropic",
      modelOverride: "claude-opus@anthropic:work",
      modelInitiatedBy: "auto" as const,
    },
    givesWay: true,
  },
];

/** Session files in one folder share one store, so each gets a folder of its own. */
async function ownStorePath(tmpDir: string, name: string): Promise<string> {
  const dir = path.join(tmpDir, path.basename(name, ".json"));
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, name);
}

describe("fallback promotion fails closed when a picked account cannot be checked", () => {
  let tmpDir = "";
  let agentDir = "";
  let authPath = "";
  const prevEnv: Record<string, string | undefined> = {};

  const setEnv = (key: string, value: string) => {
    prevEnv[key] = process.env[key];
    process.env[key] = value;
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-unreadable-store-fallback-"));
    agentDir = path.join(tmpDir, "agent");
    await fs.mkdir(agentDir, { recursive: true });
    authPath = path.join(agentDir, "auth-profiles.json");
    setEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    setEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    setEnv("PI_CODING_AGENT_DIR", agentDir);
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    clearSessionStoreCacheForTest();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
      delete prevEnv[key];
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  it.each(PICKED_ACCOUNTS)(
    "keeps an account picked $what while auth-profiles.json is corrupt (reply and agent-command paths)",
    async ({ pick, givesWay }) => {
      await fs.writeFile(authPath, "{ not valid json", "utf-8");

      const storePath = path.join(tmpDir, "sessions.json");
      const sessionKey = "main";
      const sessionEntry: SessionEntry = {
        sessionId: "sess-unreadable",
        updatedAt: Date.now(),
        ...pick,
      };
      await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
      const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

      const mockBillingFallback = () => {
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
      };

      // 1. Reply path with real corrupt auth-profiles.json: skips promotion and keeps the user pin.
      mockBillingFallback();
      await runReplyAgent({
        commandBody: "hello",
        followupRun: makeFollowupRun(agentDir),
        queueKey: sessionKey,
        resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx: {
          Provider: "telegram",
          OriginatingTo: "chat",
          AccountId: "primary",
          MessageSid: "msg",
          Surface: "telegram",
        } as unknown as TemplateContext,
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

      expect(getAuthStoreLoadError(agentDir)).toBeDefined();
      const afterCorruptReply = loadSessionStore(storePath, "test")[sessionKey];
      expect(afterCorruptReply).toMatchObject(pick);
      expect(afterCorruptReply?.modelOverride).toBe(pick.modelOverride);
      expect(afterCorruptReply?.modelPromotedFrom).toBeUndefined();

      // 2. Agent-command path (`promoteSessionFallbackModel`) with the same corrupt store: also skips.
      const cmdWhileCorrupt = await promoteSessionFallbackModel({
        sessionKey,
        storePath,
        sessionStore,
        agentDir,
        expectedSelection: captureSessionSelectionSnapshot(afterCorruptReply),
        provider: "openai-codex",
        model: "gpt-5.2",
        failedModel: "anthropic/claude-opus",
      });
      expect(cmdWhileCorrupt.promoted).toBe(false);
      expect(loadSessionStore(storePath, "test")[sessionKey]).toMatchObject(pick);

      // 3. Make auth-profiles.json readable again -> on both paths a pick alone stays, and Auto's model gives way.
      await fs.writeFile(authPath, GOOD_STORE_JSON, "utf-8");
      clearRuntimeAuthProfileStoreSnapshots();

      mockBillingFallback();
      await runReplyAgent({
        commandBody: "hello again",
        followupRun: makeFollowupRun(agentDir),
        queueKey: sessionKey,
        resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing: createMockTypingController(),
        sessionCtx: {
          Provider: "telegram",
          OriginatingTo: "chat",
          AccountId: "primary",
          MessageSid: "msg-2",
          Surface: "telegram",
        } as unknown as TemplateContext,
        sessionEntry: sessionStore[sessionKey],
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

      expect(getAuthStoreLoadError(agentDir)).toBeUndefined();
      const afterReadableReply = loadSessionStore(storePath, "test")[sessionKey];
      expect(afterReadableReply?.authProfileOverride).toBe(pick.authProfileOverride);
      expect(afterReadableReply?.modelOverride).toBe(givesWay ? "gpt-5.2" : undefined);
      expect(afterReadableReply?.modelPromotedFrom).toBe(givesWay ? "anthropic/claude-opus" : undefined);

      // The agent-command path does the same.
      const cmdStorePath = await ownStorePath(tmpDir, "sessions-cmd-readable.json");
      const cmdEntry: SessionEntry = {
        sessionId: "sess-cmd-readable",
        updatedAt: Date.now(),
        ...pick,
      };
      await fs.writeFile(cmdStorePath, JSON.stringify({ [sessionKey]: cmdEntry }, null, 2), "utf-8");
      const cmdStore: Record<string, SessionEntry> = { [sessionKey]: cmdEntry };
      const cmdReadable = await promoteSessionFallbackModel({
        sessionKey,
        storePath: cmdStorePath,
        sessionStore: cmdStore,
        agentDir,
        expectedSelection: captureSessionSelectionSnapshot(cmdEntry),
        provider: "openai-codex",
        model: "gpt-5.2",
        failedModel: "anthropic/claude-opus",
      });
      expect(cmdReadable.promoted).toBe(givesWay);
      const cmdRow = loadSessionStore(cmdStorePath, "test")[sessionKey];
      expect(cmdRow?.authProfileOverride).toBe(pick.authProfileOverride);
      expect(cmdRow?.modelOverride).toBe(givesWay ? "gpt-5.2" : undefined);
    },
  );

  it("preserves a person's account pin through createModelSelectionState and resolveSessionAuthProfileOverride while auth-profiles.json is corrupt, and clears it once readable with the account absent", async () => {
    await fs.writeFile(authPath, "{ not valid json", "utf-8");

    const storePath = await ownStorePath(tmpDir, "sessions-pre-turn.json");
    const sessionKey = "main";
    const sessionEntry: SessionEntry = {
      sessionId: "sess-pre-turn",
      updatedAt: Date.now(),
      authProfileOverride: "anthropic:work",
      authProfileOverrideSource: "user",
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

    await createModelSelectionState({
      cfg: {},
      agentCfg: undefined,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      defaultProvider: "anthropic",
      defaultModel: "claude-opus",
      provider: "anthropic",
      model: "claude-opus",
      hasModelDirective: false,
    });
    expect(getAuthStoreLoadError(agentDir)).toBeDefined();
    expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe("anthropic:work");

    await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "anthropic",
      modelId: "claude-opus",
      agentDir,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
    });
    expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBe("anthropic:work");
    expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverrideSource).toBe("user");

    // Once auth-profiles.json is readable with anthropic:work absent (and no removal record), the pin clears as today.
    await fs.writeFile(
      authPath,
      `${JSON.stringify({ version: AUTH_STORE_VERSION, profiles: {} }, null, 2)}\n`,
      "utf-8",
    );
    clearRuntimeAuthProfileStoreSnapshots();

    await resolveSessionAuthProfileOverride({
      cfg: {},
      provider: "anthropic",
      modelId: "claude-opus",
      agentDir,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
    });
    expect(getAuthStoreLoadError(agentDir)).toBeUndefined();
    expect(loadSessionStore(storePath, "test")[sessionKey]?.authProfileOverride).toBeUndefined();
  });

  it.each(PICKED_ACCOUNTS)(
    "keeps an account picked $what on a row held in memory while its extension isn't confirmed installed",
    async ({ pick, givesWay }) => {
      await fs.writeFile(authPath, GOOD_STORE_JSON, "utf-8");
      const sessionKey = "main";
      const sessionEntry: SessionEntry = {
        sessionId: "sess-unknown-extension",
        updatedAt: Date.now(),
        ...pick,
      };
      const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

      // The chat's route is on another provider than the picked account; that route fails and a third provider answers.
      const runTurn = async () => {
        runWithModelFallbackMock.mockImplementationOnce(
          async ({ run }: { run: (p: string, m: string) => Promise<unknown> }) => ({
            result: await run("openai-codex", "gpt-5.2"),
            provider: "openai-codex",
            model: "gpt-5.2",
            attempts: [
              {
                provider: "google",
                model: "gemini-3-pro",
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
        const followupRun = makeFollowupRun(agentDir);
        followupRun.run.provider = "google";
        followupRun.run.model = "gemini-3-pro";
        await runReplyAgent({
          commandBody: "hello",
          followupRun,
          queueKey: sessionKey,
          resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
          shouldSteer: false,
          shouldFollowup: false,
          isActive: false,
          isStreaming: false,
          typing: createMockTypingController(),
          sessionCtx: {
            Provider: "telegram",
            OriginatingTo: "chat",
            AccountId: "primary",
            MessageSid: "msg",
            Surface: "telegram",
          } as unknown as TemplateContext,
          sessionEntry: sessionStore[sessionKey],
          sessionStore,
          sessionKey,
          storePath: undefined,
          defaultModel: "google/gemini-3-pro",
          agentCfgContextTokens: 100_000,
          resolvedVerboseLevel: "off",
          isNewSession: false,
          blockStreamingEnabled: false,
          resolvedBlockStreamingBreak: "message_end",
          shouldInjectGroupIntro: false,
          typingMode: "instant",
        });
      };

      try {
        for (const missing of ["unknown", "not_installed"] as const) {
          setProviderExtensionInstalledStateResolver((providerId) =>
            providerId === "anthropic" ? missing : "installed",
          );
          await runTurn();
          expect(sessionStore[sessionKey]).toMatchObject(pick);
          expect(sessionStore[sessionKey]?.modelOverride).toBe(pick.modelOverride);
          expect(sessionStore[sessionKey]?.modelPromotedFrom).toBeUndefined();
        }

        setProviderExtensionInstalledStateResolver(() => "installed");
        await runTurn();
        expect(sessionStore[sessionKey]?.authProfileOverride).toBe(pick.authProfileOverride);
        expect(sessionStore[sessionKey]?.modelOverride).toBe(givesWay ? "gpt-5.2" : undefined);
        expect(sessionStore[sessionKey]?.modelPromotedFrom).toBe(givesWay ? "google/gemini-3-pro" : undefined);
      } finally {
        setProviderExtensionInstalledStateResolver(undefined);
      }
    },
  );
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthProfileStore, type AuthProfileStore } from "../../agents/auth-profiles/store.js";
import { ModelSwitchRequest } from "../../agents/pi-embedded-runner/run/model-switch-seam.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { makeModelFallbackCfg } from "../../agents/test-helpers/model-fallback-config-fixture.js";
import { updateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import type { TemplateContext } from "../templating.js";
import type { FollowupRun } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedPiAgentMock = vi.fn();

vi.mock("../../agents/pi-embedded.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/pi-embedded.js")>("../../agents/pi-embedded.js");
  return {
    ...actual,
    runEmbeddedPiAgent: (params: unknown) => runEmbeddedPiAgentMock(params),
  };
});

const { runAgentTurnWithFallback } = await import("./agent-runner-execution.js");

describe("runAgentTurnWithFallback: mid-turn pool refresh on ModelSwitchRequest (T-1212)", () => {
  let tmpDir = "";

  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-runner-exec-pool-switch-"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    runEmbeddedPiAgentMock.mockReset();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setLoggerOverride(null);
    resetLogger();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("continues on the switched model inside the newly assigned session pool with no fallback transition", async () => {
    const agentDir = path.join(tmpDir, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const storePath = path.join(tmpDir, "sessions.json");
    const sessionKey = "agent:main:aa:1ce1465d-4afe-4501-a631-56dca4534db7";
    const sessionId = "16ff7ec2-76d0-41c8-88c3-9009e61c8389";
    const codexAccount = "openai-codex:via:cliproxy:a6";
    const g1OpusAccount = "anthropic:via:cliproxy:a8";

    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [codexAccount]: {
          type: "api_key",
          provider: "openai-codex",
          key: "test-codex-key", // secret-scan-ok: inert fixture
        },
        [g1OpusAccount]: {
          type: "api_key",
          provider: "anthropic",
          key: "test-opus-key", // secret-scan-ok: inert fixture
        },
      },
      accountPlace: {
        [codexAccount]: "routable",
        [g1OpusAccount]: "routable",
      },
      arcUse: {
        [codexAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        [g1OpusAccount]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
      },
    };
    saveAuthProfileStore(authStore, agentDir);

    writeAccountPool({
      id: "codex-pool",
      name: "Codex Pool",
      isDefault: false,
      accountOrder: [codexAccount],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [g1OpusAccount, codexAccount],
      strategy: { kind: "inherit" },
    });

    const initialEntry: SessionEntry = {
      sessionId,
      updatedAt: Date.now(),
      poolId: "codex-pool",
      poolAssignedBy: "operator",
      authProfileOverride: codexAccount,
      authProfileOverrideSource: "auto",
    } as SessionEntry;

    await updateSessionStoreEntry({
      storePath,
      sessionKey,
      update: async () => initialEntry,
    });

    const calls: Array<{
      provider?: string;
      model?: string;
      poolId?: string;
      authProfileId?: string;
      fallbackTransition?: unknown;
    }> = [];
    runEmbeddedPiAgentMock.mockImplementation(async (callParams: Record<string, unknown>) => {
      calls.push({
        provider: callParams.provider as string | undefined,
        model: callParams.model as string | undefined,
        poolId: callParams.poolId as string | undefined,
        authProfileId: callParams.authProfileId as string | undefined,
        fallbackTransition: callParams.fallbackTransition,
      });
      if (calls.length === 1) {
        // Mid-turn assign_pool(session, "g1") updates sessions.db; activeSessionEntry snapshot stays stale.
        await updateSessionStoreEntry({
          storePath,
          sessionKey,
          update: async (existing) => ({
            ...existing,
            poolId: "g1",
            poolAssignedBy: "agent",
            updatedAt: Date.now(),
          }),
        });
        throw new ModelSwitchRequest({
          from: { provider: "openai-codex", model: "gpt-6.2-sol" },
          target: { provider: "anthropic", model: "claude-opus-5-5" },
        });
      }
      return {
        payloads: [{ text: "resumed on Opus in G1" }],
        meta: {
          durationMs: 10,
          agentMeta: {
            sessionId,
            provider: "anthropic",
            model: "claude-opus-5-5",
          },
        },
      };
    });

    const cfg = makeModelFallbackCfg();
    const followupRun = {
      prompt: "restore G1 and Opus",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir,
        sessionId,
        sessionKey,
        sessionFile: path.join(tmpDir, `${sessionId}.jsonl`),
        workspaceDir: tmpDir,
        config: cfg,
        provider: "openai-codex",
        model: "gpt-6.2-sol",
        poolId: "codex-pool",
        authProfileId: codexAccount,
        authProfileIdSource: "auto",
        thinkLevel: "xhigh",
        verboseLevel: "off",
        reasoningLevel: "off",
        timeoutMs: 30_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const outcome = await runAgentTurnWithFallback(
      {
        commandBody: "restore G1 and Opus",
        followupRun,
        sessionCtx: { Surface: "webchat", Provider: "webchat" } as unknown as TemplateContext,
        typingSignals: createMockTypingController() as never,
        blockReplyPipeline: null,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        applyReplyToMode: (payload) => payload,
        shouldEmitToolResult: () => false,
        shouldEmitToolOutput: () => false,
        pendingToolTasks: new Set(),
        resetSessionAfterRoleOrderingConflict: async () => false,
        isSentry: false,
        sessionKey,
        // Intentionally returns the stale turn-start snapshot (matching agent-runner.ts).
        getActiveSessionEntry: () => initialEntry,
        storePath,
        resolvedVerboseLevel: "off",
        isOpeningTurn: false,
      },
      () => {},
    );

    expect(outcome.kind).toBe("success");
    if (outcome.kind !== "success") {
      return;
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      provider: "openai-codex",
      model: "gpt-6.2-sol",
      poolId: "codex-pool",
    });
    expect(calls[1]).toMatchObject({
      provider: "anthropic",
      model: "claude-opus-5-5",
      poolId: "g1",
      fallbackTransition: undefined,
    });
    expect(calls[1]?.authProfileId).toBeUndefined();
    expect(outcome.fallbackProvider).toBe("anthropic");
    expect(outcome.fallbackModel).toBe("claude-opus-5-5");
    expect(outcome.fallbackAttempts).toEqual([]);
  });
});

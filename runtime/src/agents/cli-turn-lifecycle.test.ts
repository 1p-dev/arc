import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as queueCleanupTesting } from "../auto-reply/reply/queue/cleanup.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { cleanupSessionBeforeMutation } from "../gateway/session-reset-service.js";
import { readSessionMessages } from "../gateway/session-utils.fs.js";
import {
  __testing as cliActiveRunsTesting,
  inspectCliTurnForSession,
  peekStoppedCliTurn,
  recordStoppedCliTurn,
  stopCliRunForSession,
} from "./cli-active-runs.js";
import { readPendingStoppedCliTurn, runCliTurnWithLifecycle } from "./cli-turn-lifecycle.js";
import { runWithModelFallback } from "./model-fallback.js";
import type { EmbeddedContextFile } from "./pi-embedded-helpers.js";
import { resolveEmbeddedSessionLane } from "./pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { flushRouterCaches } from "./routing/router.js";
import {
  resetModelFallbackFixture,
  seedConnectedRoutingDefaultChain,
} from "./test-helpers/model-fallback-config-fixture.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

const OWNER_TURN = { origin: { origin: "operator" as const, passedOn: false } };
const SUPERSEDED_ABORT_NOTICE_TEXT =
  "[Response interrupted: Replaced by a newer message. " +
  "The turn above was stopped and will not be restarted automatically.]";

const hoisted = vi.hoisted(() => ({
  supervisorSpawnMock: vi.fn(),
  mutateError: null as Error | null,
  resolveBootstrapContextForRunMock: vi.fn<
    () => Promise<{ bootstrapFiles: WorkspaceBootstrapFile[]; contextFiles: EmbeddedContextFile[] }>
  >(async () => ({ bootstrapFiles: [], contextFiles: [] })),
}));

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.supervisorSpawnMock(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));

vi.mock("./bootstrap-files.js", () => ({
  makeBootstrapWarn: () => () => {},
  resolveBootstrapContextForRun: hoisted.resolveBootstrapContextForRunMock,
}));

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    mutateSessionStoreEntry: vi.fn(async (params: Parameters<typeof actual.mutateSessionStoreEntry>[0]) => {
      if (hoisted.mutateError) {
        throw hoisted.mutateError;
      }
      return actual.mutateSessionStoreEntry(params);
    }),
  };
});

function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for CLI lifecycle condition"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function createDeferredManagedRun() {
  let resolveWait!: (result: {
    reason: "exit" | "manual-cancel";
    exitCode: number | null;
    exitSignal: NodeJS.Signals | null;
    durationMs: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    noOutputTimedOut: boolean;
  }) => void;
  let spawned = false;
  let settled = false;
  const waitPromise = new Promise<Parameters<typeof resolveWait>[0]>((resolve) => {
    resolveWait = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
  });
  const cancel = vi.fn((reason?: "manual-cancel") => {
    resolveWait({
      reason: reason ?? "manual-cancel",
      exitCode: null,
      exitSignal: "SIGTERM",
      durationMs: 10,
      stdout: "",
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    });
  });

  return {
    spawnImpl: () => {
      spawned = true;
      return Promise.resolve({
        runId: "sup-lifecycle-run",
        pid: 3141,
        startedAtMs: Date.now(),
        stdin: undefined,
        wait: () => waitPromise,
        cancel,
      });
    },
    cancel,
    isSpawned: () => spawned,
    finishExit: (stdout: string) => {
      resolveWait({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 15,
        stdout,
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    },
  };
}

function seedTwoCliCandidates(tempDir: string): PlayerOneConfig {
  setProvidersDbPathForTests(path.join(tempDir, "providers.db"));
  if (!getProvider("claude-cli")) {
    upsertProvider({ id: "claude-cli", type: "claude-cli", enabled: true, discovery: false }, "operator");
  }
  if (!getProvider("codex-cli")) {
    upsertProvider({ id: "codex-cli", type: "codex-cli", enabled: true, discovery: false }, "operator");
  }
  flushRouterCaches();
  seedConnectedRoutingDefaultChain(["claude-cli/opus", "codex-cli/gpt-5.2-codex"]);
  return {
    agents: {
      defaults: {
        model: { primary: "claude-cli/opus", fallbacks: ["codex-cli/gpt-5.2-codex"] },
        models: { "claude-cli/opus": {}, "codex-cli/gpt-5.2-codex": {} },
        workspace: tempDir,
      },
    },
  } as PlayerOneConfig;
}

describe("CLI turn lifecycle aftermath fault isolation and stopped-turn note scoping", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-turn-lifecycle-"));
    hoisted.supervisorSpawnMock.mockReset();
    hoisted.mutateError = null;
    hoisted.resolveBootstrapContextForRunMock.mockReset().mockResolvedValue({
      bootstrapFiles: [],
      contextFiles: [],
    });
    queueCleanupTesting.setDepsForTests({ resolveEmbeddedSessionLane });
    cliActiveRunsTesting.reset();
  });

  afterEach(() => {
    hoisted.mutateError = null;
    queueCleanupTesting.resetDepsForTests();
    cliActiveRunsTesting.reset();
    setProvidersDbPathForTests(null);
    resetModelFallbackFixture();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("does not fail an answered CLI run or fall back to another model when session-store save throws", async () => {
    const storePath = path.join(tempDir, "sessions.json");
    const sessionKey = "agent:main:main";
    const sessionId = "sess-store-err-answered";
    const sessionFile = path.join(tempDir, `${sessionId}.jsonl`);
    const entry: SessionEntry = {
      sessionId,
      sessionFile,
      updatedAt: 1_000,
    };
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: { ...entry } };

    const cfg = seedTwoCliCandidates(tempDir);
    const runSubproc = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(runSubproc.spawnImpl);
    hoisted.mutateError = new Error("SQLITE_BUSY: database is locked");

    const aftermathErrors: Array<{ kind: string; error: unknown }> = [];
    const attemptedModels: string[] = [];

    const fallbackPromise = runWithModelFallback({
      cfg,
      provider: "claude-cli",
      model: "opus",
      runId: "run-answered-store-err",
      fallbacksOverride: ["codex-cli/gpt-5.2-codex"],
      run: async (provider, model) => {
        attemptedModels.push(`${provider}/${model}`);
        if (provider !== "claude-cli") {
          throw new Error("Fallback model must not run after CLI already answered");
        }
        return runCliTurnWithLifecycle({
          cli: {
            turn: OWNER_TURN,
            sessionId,
            sessionKey,
            sessionFile,
            workspaceDir: tempDir,
            config: cfg,
            prompt: "Summarize the budget",
            userRequestText: "Summarize the budget",
            provider,
            model,
            timeoutMs: 10_000,
            runId: "run-answered-store-err",
          },
          storePath,
          sessionStore,
          getSessionEntry: () => sessionStore[sessionKey],
          onAftermathError: (kind, error) => {
            aftermathErrors.push({ kind, error });
          },
          transcript: {
            body: "Summarize the budget",
            sessionAgentId: "main",
            sessionCwd: tempDir,
            sessionFile,
            useStoreForTranscript: false,
          },
        });
      },
    });

    try {
      await waitFor(() => runSubproc.isSpawned());
      runSubproc.finishExit(JSON.stringify({ message: "Paid answer from CLI", session_id: "cli-sid-paid" }));
      const outcome = await fallbackPromise;

      expect(attemptedModels).toEqual(["claude-cli/opus"]);
      expect(outcome.provider).toBe("claude-cli");
      expect(outcome.result.payloads?.[0]?.text).toBe("Paid answer from CLI");
      expect(aftermathErrors).toHaveLength(1);
      expect(aftermathErrors[0]?.kind).toBe("session");

      const messages = readSessionMessages(sessionId, storePath, sessionFile);
      expect(messages).toHaveLength(2);
      expect(messages[1]).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "Paid answer from CLI" }],
      });
    } finally {
      runSubproc.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await fallbackPromise.catch(() => undefined);
    }
  });

  it("does not fail a stopped CLI run or lose the stopped-turn note when session-store save throws", async () => {
    const storePath = path.join(tempDir, "sessions.json");
    const sessionKey = "agent:main:main";
    const sessionId = "sess-store-err-stopped";
    const sessionFile = path.join(tempDir, `${sessionId}.jsonl`);
    const entry: SessionEntry = {
      sessionId,
      sessionFile,
      updatedAt: 1_000,
      cliSessionIds: { "claude-cli": "written-sid-1" },
      cliSessionMarks: { "claude-cli": "written-sid-1" },
    };
    fs.writeFileSync(storePath, JSON.stringify({ [sessionKey]: entry }, null, 2));
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: { ...entry } };

    const cfg = seedTwoCliCandidates(tempDir);
    const runSubproc = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(runSubproc.spawnImpl);
    hoisted.mutateError = new Error("SQLITE_BUSY: database is locked");

    const aftermathErrors: Array<{ kind: string; error: unknown }> = [];
    const attemptedModels: string[] = [];

    const fallbackPromise = runWithModelFallback({
      cfg,
      provider: "claude-cli",
      model: "opus",
      runId: "run-stopped-store-err",
      fallbacksOverride: ["codex-cli/gpt-5.2-codex"],
      run: async (provider, model) => {
        attemptedModels.push(`${provider}/${model}`);
        if (provider !== "claude-cli") {
          throw new Error("Fallback model must not run after operator stopped CLI turn");
        }
        return runCliTurnWithLifecycle({
          cli: {
            turn: OWNER_TURN,
            sessionId,
            sessionKey,
            sessionFile,
            workspaceDir: tempDir,
            config: cfg,
            prompt: "Draft the long migration guide",
            userRequestText: "Draft the long migration guide",
            allowOperatorStop: true,
            provider,
            model,
            timeoutMs: 10_000,
            runId: "run-stopped-store-err",
            cliSessionId: "written-sid-1",
            cliSessionMarked: true,
          },
          storePath,
          sessionStore,
          getSessionEntry: () => sessionStore[sessionKey],
          onAftermathError: (kind, error) => {
            aftermathErrors.push({ kind, error });
          },
          transcript: {
            body: "Draft the long migration guide",
            sessionAgentId: "main",
            sessionCwd: tempDir,
            sessionFile,
            useStoreForTranscript: false,
          },
        });
      },
    });

    try {
      await waitFor(() => runSubproc.isSpawned());
      await waitFor(() => inspectCliTurnForSession(sessionKey).kind === "running_resumable");
      expect(stopCliRunForSession(sessionKey, "run-stopped-store-err")).toBe(true);

      const outcome = await fallbackPromise;
      expect(attemptedModels).toEqual(["claude-cli/opus"]);
      expect(outcome.result.meta.aborted).toBe(true);
      expect(outcome.result.meta.abortReason).toBe("superseded");
      expect(aftermathErrors).toHaveLength(1);
      expect(aftermathErrors[0]?.kind).toBe("session");

      const stoppedNote = peekStoppedCliTurn(sessionKey, { expectedSessionId: sessionId });
      expect(stoppedNote).toMatchObject({
        sessionId,
        promptSummary: "Draft the long migration guide",
        provider: "claude-cli",
      });

      const messages = readSessionMessages(sessionId, storePath, sessionFile);
      expect(messages).toHaveLength(2);
      expect(messages[1]).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: SUPERSEDED_ABORT_NOTICE_TEXT }],
      });
    } finally {
      runSubproc.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await fallbackPromise.catch(() => undefined);
    }
  });

  it("clears stopped-turn notes on reset and delete and blocks stale notes for a new sessionId", async () => {
    const sessionKey = "agent:main:main";
    const cfg = {} as PlayerOneConfig;
    const target = {
      agentId: "main",
      storePath: path.join(tempDir, "sessions.json"),
      canonicalKey: sessionKey,
      storeKeys: [sessionKey, "main"],
    };

    // 1. Reset clears any pending stopped-turn note immediately.
    recordStoppedCliTurn(sessionKey, {
      sessionId: "sess-old-reset",
      promptSummary: "Work before reset",
      provider: "claude-cli",
      stoppedAt: Date.now(),
    });
    expect(peekStoppedCliTurn(sessionKey)?.promptSummary).toBe("Work before reset");
    await cleanupSessionBeforeMutation({
      cfg,
      key: sessionKey,
      target,
      entry: { sessionId: "sess-old-reset", updatedAt: 1_000 },
      reason: "session-reset",
    });
    expect(peekStoppedCliTurn(sessionKey)).toBeUndefined();

    // 2. Delete clears any pending stopped-turn note immediately (including without an entry).
    recordStoppedCliTurn(sessionKey, {
      sessionId: "sess-old-delete",
      promptSummary: "Work before delete",
      provider: "codex-cli",
      stoppedAt: Date.now(),
    });
    await cleanupSessionBeforeMutation({
      cfg,
      key: sessionKey,
      target,
      entry: undefined,
      reason: "session-delete",
    });
    expect(peekStoppedCliTurn(sessionKey)).toBeUndefined();

    // 3. Even if a stopped turn finishes recording AFTER reset/delete, a new chat sessionId never reads it.
    recordStoppedCliTurn(sessionKey, {
      sessionId: "sess-old-late",
      promptSummary: "Late note from old chat",
      provider: "claude-cli",
      stoppedAt: Date.now(),
    });
    expect(
      readPendingStoppedCliTurn({
        sessionKey,
        sessionId: "sess-new-after-reset",
      }),
    ).toBeUndefined();
    expect(peekStoppedCliTurn(sessionKey)).toBeUndefined();

    // 4. Same sessionId still reads the note normally.
    recordStoppedCliTurn(sessionKey, {
      sessionId: "sess-same",
      promptSummary: "Same chat interrupted work",
      provider: "claude-cli",
      stoppedAt: Date.now(),
    });
    const matched = readPendingStoppedCliTurn({
      sessionKey,
      sessionId: "sess-same",
    });
    expect(matched?.stoppedTurn.promptSummary).toBe("Same chat interrupted work");
    expect(matched?.contextText).toContain("Same chat interrupted work");
  });
});

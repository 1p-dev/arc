import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { markAgentRunWorkWatched, resetAgentRunWorkListenersForTest } from "../infra/agent-run-work.js";
import { runClaudeCliAgent, runCliAgent } from "./cli-runner.js";
import { FailoverError } from "./failover-error.js";
import type { EmbeddedContextFile } from "./pi-embedded-helpers.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

const OWNER_TURN = { origin: { origin: "operator" as const, passedOn: false } };

type CliActiveRunsModule = typeof import("./cli-active-runs.js");

async function loadCliActiveRuns(): Promise<CliActiveRunsModule | null> {
  try {
    return await import("./cli-active-runs.js");
  } catch {
    return null;
  }
}

type SpawnInput = {
  argv?: string[];
  onStdout?: (chunk: string) => void;
};

const hoisted = vi.hoisted(() => ({
  supervisorSpawnMock: vi.fn(),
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

function waitFor(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for CLI runner state"));
        return;
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

function claudeSessionFilePath(claudeConfigDir: string, workspaceDir: string, sessionId: string): string {
  const canonical = fs.realpathSync(workspaceDir);
  const slug = canonical.replace(/[^a-zA-Z0-9]/g, "-");
  return path.join(claudeConfigDir, "projects", slug, `${sessionId}.jsonl`);
}

function codexRolloutFilePath(codexHome: string, threadId: string): string {
  const now = new Date();
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return path.join(codexHome, "sessions", yyyy, mm, dd, `rollout-${yyyy}-${mm}-${dd}T12-00-00-${threadId}.jsonl`);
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
  let capturedOnStdout: ((chunk: string) => void) | undefined;
  let capturedArgv: string[] = [];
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
      durationMs: 15,
      stdout: "",
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    });
  });

  const spawnImpl = (input: SpawnInput) => {
    spawned = true;
    capturedArgv = input.argv ?? [];
    capturedOnStdout = input.onStdout;
    return Promise.resolve({
      runId: "sup-run-deferred",
      pid: 9876,
      startedAtMs: Date.now(),
      stdin: undefined,
      wait: () => waitPromise,
      cancel,
    });
  };

  return {
    spawnImpl,
    cancel,
    isSpawned: () => spawned,
    argv: () => capturedArgv,
    emitStdout: (chunk: string) => capturedOnStdout?.(chunk),
    finishExit: (stdout: string, opts: { exitCode?: number; stderr?: string } = {}) => {
      resolveWait({
        reason: "exit",
        exitCode: opts.exitCode ?? 0,
        exitSignal: null,
        durationMs: 20,
        stdout,
        stderr: opts.stderr ?? "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    },
  };
}

describe("command-line runner operator stop and written-session proofs", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-runner-op-stop-"));
    hoisted.supervisorSpawnMock.mockReset();
    hoisted.resolveBootstrapContextForRunMock.mockReset().mockResolvedValue({
      bootstrapFiles: [],
      contextFiles: [],
    });
    resetAgentRunWorkListenersForTest();
    (await loadCliActiveRuns())?.__testing.reset();
  });

  afterEach(async () => {
    resetAgentRunWorkListenersForTest();
    (await loadCliActiveRuns())?.__testing.reset();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps fresh claude turns unresumable until claude writes a conversation record to its session file", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:claude-stop";
    const claudeConfigDir = path.join(tempDir, "claude-config");
    const workspaceDir = path.join(tempDir, "claude-ws");
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "claude-cli": {
              command: "claude",
              env: { CLAUDE_CONFIG_DIR: claudeConfigDir },
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    const deferred = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(deferred.spawnImpl);

    const savedIds: Array<{ sessionId: string; startedHere: boolean }> = [];
    const runPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-claude-1",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-claude-1.jsonl"),
      workspaceDir,
      config: cfg,
      prompt: "[system context]\n\nWrite a detailed architecture report.",
      userRequestText: "Write a detailed architecture report.",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-claude-stop-1",
      onCliSessionId: (info) => {
        savedIds.push(info);
        return true;
      },
    });

    try {
      await waitFor(() => deferred.isSpawned());
      expect(activeRuns).not.toBeNull();
      if (!activeRuns) {
        return;
      }

      const argv = deferred.argv();
      const sessionIdFlagIndex = argv.indexOf("--session-id");
      expect(sessionIdFlagIndex).toBeGreaterThan(-1);
      const chosenSessionId = argv[sessionIdFlagIndex + 1] ?? "";
      expect(chosenSessionId.length).toBeGreaterThan(0);

      // Spawning alone is not proof: must stay unresumable and save nothing yet.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(savedIds).toEqual([]);
      expect(activeRuns.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-claude-stop-1",
        provider: "claude-cli",
      });

      // An empty or queue-operation-only file is still rejected by `claude --resume`.
      const sessionPath = claudeSessionFilePath(claudeConfigDir, workspaceDir, chosenSessionId);
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(sessionPath, "");
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(savedIds).toEqual([]);
      expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");

      fs.writeFileSync(
        sessionPath,
        `${JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: chosenSessionId })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(savedIds).toEqual([]);
      expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");

      // Once Claude writes a complete `user` record, the session is proven written and stoppable.
      fs.appendFileSync(sessionPath, `${JSON.stringify({ type: "user", sessionId: chosenSessionId })}\n`);
      await waitFor(() => activeRuns.inspectCliTurnForSession(sessionKey).kind === "running_resumable");

      expect(activeRuns.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_resumable",
        runId: "run-claude-stop-1",
        provider: "claude-cli",
        sessionId: chosenSessionId,
      });
      expect(savedIds).toEqual([{ sessionId: chosenSessionId, startedHere: true }]);

      expect(activeRuns.stopCliRunForSession(sessionKey, "run-claude-stop-1")).toBe(true);
      const result = await runPromise;

      expect(deferred.cancel).toHaveBeenCalledWith("manual-cancel");
      expect(result.payloads).toBeUndefined();
      expect(result.meta.aborted).toBe(true);
      expect(result.meta.abortReason).toBe("superseded");
      expect(result.meta.stopReason).toBe("aborted");
      expect(result.meta.agentMeta).toMatchObject({
        sessionId: chosenSessionId,
        cliSessionStarted: true,
        provider: "claude-cli",
        model: "opus",
      });

      const stoppedContext = activeRuns.peekStoppedCliTurn(sessionKey, { expectedSessionId: "sess-claude-1" });
      expect(stoppedContext).toMatchObject({
        sessionId: "sess-claude-1",
        promptSummary: "Write a detailed architecture report.",
        provider: "claude-cli",
      });
      const contextText = activeRuns.formatStoppedCliTurnContext(stoppedContext!);
      expect(contextText).toContain("Write a detailed architecture report.");
      expect(activeRuns.inspectCliTurnForSession(sessionKey)).toEqual({ kind: "none" });
    } finally {
      deferred.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await runPromise.catch(() => undefined);
    }
  });

  it("keeps fresh codex turns unresumable past session_meta until a real user message lands", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:codex-stop";
    const codexHome = path.join(tempDir, "codex-home");
    const workspaceDir = path.join(tempDir, "codex-ws");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "codex-cli": {
              command: "codex",
              env: { CODEX_HOME: codexHome },
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    const deferred = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(deferred.spawnImpl);

    const savedIds: Array<{ sessionId: string; startedHere: boolean }> = [];
    const runPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-codex-1",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-codex-1.jsonl"),
      workspaceDir,
      config: cfg,
      prompt: "Refactor the parser module.",
      userRequestText: "Refactor the parser module.",
      allowOperatorStop: true,
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 10_000,
      runId: "run-codex-stop-1",
      onCliSessionId: (info) => {
        savedIds.push(info);
        return true;
      },
    });

    const threadId = "01a2ad5a-0000-4000-8000-000000000001";
    try {
      await waitFor(() => deferred.isSpawned());
      expect(activeRuns).not.toBeNull();
      if (!activeRuns) {
        return;
      }
      expect(activeRuns.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-codex-stop-1",
        provider: "codex-cli",
      });

      // Split thread.started across two stdout chunks: still unresumable before rollout exists!
      deferred.emitStdout('{"type":"thread.started","thread_');
      deferred.emitStdout(`id":"${threadId}"}\n`);
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(savedIds).toEqual([]);
      expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");

      // A 0-byte rollout file is still rejected by `codex exec resume`.
      const rolloutPath = codexRolloutFilePath(codexHome, threadId);
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
      fs.writeFileSync(rolloutPath, "");
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(savedIds).toEqual([]);
      expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");

      // `session_meta` alone and Codex's preamble user items are still too early to stop.
      fs.writeFileSync(
        rolloutPath,
        [
          JSON.stringify({ type: "session_meta", payload: { id: threadId, session_id: threadId } }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: "<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>" },
              ],
            },
          }),
          JSON.stringify({
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "# AGENTS.md instructions for /tmp" }],
            },
          }),
        ].join("\n") + "\n",
      );
      deferred.emitStdout('{"type":"turn.started"}\n');
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(savedIds).toEqual([]);
      expect(activeRuns.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");

      // Once Codex flushes Turn 1's actual user message record, the thread is proven written and stoppable.
      fs.appendFileSync(
        rolloutPath,
        `${JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Refactor the parser module." }],
          },
        })}\n`,
      );

      await waitFor(() => activeRuns.inspectCliTurnForSession(sessionKey).kind === "running_resumable");
      expect(activeRuns.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_resumable",
        runId: "run-codex-stop-1",
        provider: "codex-cli",
        sessionId: threadId,
      });
      expect(savedIds).toEqual([{ sessionId: threadId, startedHere: true }]);

      expect(activeRuns.stopCliRunForSession(sessionKey, "run-codex-stop-1")).toBe(true);
      const result = await runPromise;
      expect(result.meta.aborted).toBe(true);
      expect(result.meta.abortReason).toBe("superseded");
      expect(result.meta.agentMeta?.sessionId).toBe(threadId);
      expect(activeRuns.peekStoppedCliTurn(sessionKey, { expectedSessionId: "sess-codex-1" })).toMatchObject({
        sessionId: "sess-codex-1",
        promptSummary: "Refactor the parser module.",
      });
    } finally {
      deferred.finishExit('{"type":"item.completed","item":{"type":"agent_message","text":"cleanup"}}\n');
      await runPromise.catch(() => undefined);
    }
  });

  it("keeps custom backends without proof unresumable on Turn 1 and resumable when resuming", async () => {
    const activeRuns = await loadCliActiveRuns();
    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "custom-one-shot": {
              command: "custom-one-shot",
              args: ["run"],
              output: "text",
              input: "arg",
            },
            "custom-resumable": {
              command: "custom-cli",
              args: ["run"],
              resumeArgs: ["resume", "{sessionId}"],
              sessionArg: "--session-id",
              sessionMode: "always",
              output: "text",
              input: "arg",
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    // 1. Custom backend without resumeArgs is always unresumable.
    const oneShotKey = "agent:main:webchat:custom-one-shot";
    const oneShotRun = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(oneShotRun.spawnImpl);
    const oneShotPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-custom-1",
      sessionKey: oneShotKey,
      sessionFile: path.join(tempDir, "sess-custom-1.jsonl"),
      workspaceDir: tempDir,
      config: cfg,
      prompt: "Run one-shot",
      allowOperatorStop: true,
      provider: "custom-one-shot",
      model: "default",
      timeoutMs: 10_000,
      runId: "run-custom-1",
      onCliSessionId: () => true,
    });
    try {
      await waitFor(() => oneShotRun.isSpawned());
      expect(activeRuns?.inspectCliTurnForSession(oneShotKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-custom-1",
        provider: "custom-one-shot",
      });
      oneShotRun.finishExit("one-shot reply");
      const result = await oneShotPromise;
      expect(result.payloads?.[0]?.text).toBe("one-shot reply");
    } finally {
      oneShotRun.finishExit("cleanup");
      await oneShotPromise.catch(() => undefined);
    }

    // 2. Custom backend WITH resumeArgs but no written-session proof stays unresumable on Turn 1...
    const customKey = "agent:main:webchat:custom-resumable";
    const freshCustom = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(freshCustom.spawnImpl);
    const savedCustom: Array<{ sessionId: string; startedHere: boolean }> = [];
    const freshPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-custom-2",
      sessionKey: customKey,
      sessionFile: path.join(tempDir, "sess-custom-2.jsonl"),
      workspaceDir: tempDir,
      config: cfg,
      prompt: "Fresh custom turn",
      allowOperatorStop: true,
      provider: "custom-resumable",
      model: "default",
      timeoutMs: 10_000,
      runId: "run-custom-fresh",
      onCliSessionId: (info) => {
        savedCustom.push(info);
        return true;
      },
    });
    try {
      await waitFor(() => freshCustom.isSpawned());
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(savedCustom).toEqual([]);
      expect(activeRuns?.inspectCliTurnForSession(customKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-custom-fresh",
        provider: "custom-resumable",
      });
      freshCustom.finishExit("first custom reply");
      await freshPromise;
    } finally {
      freshCustom.finishExit("cleanup");
      await freshPromise.catch(() => undefined);
    }

    // ...and becomes immediately resumable on Turn 2+ once resuming a saved session id.
    const resumedCustom = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(resumedCustom.spawnImpl);
    const resumedPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-custom-2",
      sessionKey: customKey,
      sessionFile: path.join(tempDir, "sess-custom-2.jsonl"),
      workspaceDir: tempDir,
      config: cfg,
      prompt: "Resumed custom turn",
      allowOperatorStop: true,
      provider: "custom-resumable",
      model: "default",
      timeoutMs: 10_000,
      runId: "run-custom-resumed",
      cliSessionId: "saved-custom-sid",
      cliSessionMarked: true,
      onCliSessionId: () => true,
    });
    try {
      await waitFor(() => resumedCustom.isSpawned());
      expect(activeRuns?.inspectCliTurnForSession(customKey)).toEqual({
        kind: "running_resumable",
        runId: "run-custom-resumed",
        provider: "custom-resumable",
        sessionId: "saved-custom-sid",
      });
      resumedCustom.finishExit("resumed custom reply");
      await resumedPromise;
    } finally {
      resumedCustom.finishExit("cleanup");
      await resumedPromise.catch(() => undefined);
    }
  });

  it("reports waiting_behind_other_chat on shared CLI_RUN_QUEUE and never lets Chat A stop Chat B", async () => {
    const activeRuns = await loadCliActiveRuns();
    const chatB = "agent:main:webchat:holder";
    const chatA = "agent:main:webchat:waiter";
    const runB = createDeferredManagedRun();
    const runA = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(runB.spawnImpl);
    hoisted.supervisorSpawnMock.mockImplementationOnce(runA.spawnImpl);

    const promiseB = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-b",
      sessionKey: chatB,
      sessionFile: path.join(tempDir, "sess-b.jsonl"),
      workspaceDir: tempDir,
      prompt: "Long work in chat B",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-chat-b",
      cliSessionId: "written-sid-b",
      cliSessionMarked: true,
      onCliSessionId: () => true,
    });

    let promiseA: ReturnType<typeof runCliAgent> | undefined;
    try {
      await waitFor(() => runB.isSpawned());
      expect(activeRuns).not.toBeNull();
      if (!activeRuns) {
        return;
      }
      await waitFor(() => activeRuns.inspectCliTurnForSession(chatB).kind === "running_resumable");

      promiseA = runCliAgent({
        turn: OWNER_TURN,
        sessionId: "sess-a",
        sessionKey: chatA,
        sessionFile: path.join(tempDir, "sess-a.jsonl"),
        workspaceDir: tempDir,
        prompt: "Queued work in chat A",
        provider: "claude-cli",
        model: "opus",
        timeoutMs: 10_000,
        runId: "run-chat-a",
      });

      await waitFor(() => activeRuns.inspectCliTurnForSession(chatA).kind === "waiting_behind_other_chat");
      expect(activeRuns.inspectCliTurnForSession(chatA)).toEqual({
        kind: "waiting_behind_other_chat",
        blockingSessionKey: chatB,
        queueKey: "claude-cli",
        ownRunQueued: true,
      });

      // Attempting to stop Chat B's run using Chat A's session key is refused.
      expect(activeRuns.stopCliRunForSession(chatA, "run-chat-b")).toBe(false);
      expect(runB.cancel).not.toHaveBeenCalled();

      runB.finishExit(JSON.stringify({ message: "Chat B done", session_id: "written-sid-b" }));
      const resB = await promiseB;
      expect(resB.payloads?.[0]?.text).toBe("Chat B done");

      await waitFor(() => runA.isSpawned());
      runA.finishExit(JSON.stringify({ message: "Chat A done", session_id: "sid-a" }));
      const resA = await promiseA;
      expect(resA.payloads?.[0]?.text).toBe("Chat A done");
    } finally {
      runB.finishExit(JSON.stringify({ message: "cleanup", session_id: "written-sid-b" }));
      runA.finishExit(JSON.stringify({ message: "cleanup", session_id: "sid-a" }));
      await Promise.allSettled([promiseB, promiseA ?? Promise.resolve()]);
    }
  });

  it("keeps main session_expired retry behaviour on watched turns without dropping registration", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:retry-stays-registered";
    const attempt1 = createDeferredManagedRun();
    const attempt2 = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(attempt1.spawnImpl).mockImplementationOnce(attempt2.spawnImpl);

    const releaseWatch = markAgentRunWorkWatched("run-retry-reg");
    let sawStarted = false;
    const observedKindsAfterStart: string[] = [];
    const unsubscribe = activeRuns?.onCliRunStateChange((changedKey) => {
      if (changedKey !== sessionKey) {
        return;
      }
      const kind = activeRuns.inspectCliTurnForSession(sessionKey).kind;
      if (kind !== "none") {
        sawStarted = true;
      }
      if (sawStarted) {
        observedKindsAfterStart.push(kind);
      }
    });

    const runPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-retry-reg",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-retry-reg.jsonl"),
      workspaceDir: tempDir,
      prompt: "Retry without releasing",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-retry-reg",
      cliSessionId: "expired-retry-sid",
      cliSessionMarked: true,
      onCliSessionId: () => true,
    });

    try {
      await waitFor(() => attempt1.isSpawned());
      attempt1.finishExit("", {
        exitCode: 1,
        stderr: "session expired",
      });
      await waitFor(() => attempt2.isSpawned());
      // Between attempt 1 failing and attempt 2 spawning, the run must never have dropped to "none",
      // and the fresh retry starts unresumable until written-session proof arrives.
      expect(sawStarted).toBe(true);
      expect(observedKindsAfterStart).not.toContain("none");
      expect(activeRuns?.inspectCliTurnForSession(sessionKey).kind).toBe("running_unresumable");

      attempt2.finishExit(JSON.stringify({ message: "Recovered without gap", session_id: "fresh-retry-sid" }));
      const result = await runPromise;
      expect(result.payloads?.[0]?.text).toBe("Recovered without gap");
      expect(activeRuns?.inspectCliTurnForSession(sessionKey)).toEqual({ kind: "none" });
    } finally {
      releaseWatch();
      unsubscribe?.();
      attempt1.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      attempt2.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await runPromise.catch(() => undefined);
    }

    // Without sessionKey, cli-runner still does not retry internally (matches main).
    hoisted.supervisorSpawnMock.mockReset();
    const noKeyFail = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(noKeyFail.spawnImpl);
    const noKeyPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-no-key",
      sessionFile: path.join(tempDir, "sess-no-key.jsonl"),
      workspaceDir: tempDir,
      prompt: "No sessionKey",
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-no-key",
      cliSessionId: "no-key-sid",
      cliSessionMarked: true,
    });
    let noKeyError: unknown;
    try {
      await waitFor(() => noKeyFail.isSpawned());
      noKeyFail.finishExit("", {
        exitCode: 1,
        stderr: "session expired",
      });
      await noKeyPromise;
    } catch (error) {
      noKeyError = error;
    }
    expect(noKeyError).toBeInstanceOf(FailoverError);
    expect(hoisted.supervisorSpawnMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the finished reply when a stop lands after the program already exited cleanly", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:stop-after-clean-exit";
    const claudeConfigDir = path.join(tempDir, "claude-clean-cfg");
    const workspaceDir = path.join(tempDir, "claude-clean-ws");
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "claude-cli": {
              command: "claude",
              env: { CLAUDE_CONFIG_DIR: claudeConfigDir },
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    // Case A: stop arrives while earlySessionSave is still resolving after exitCode 0.
    let resolveEarlySave!: (saved: boolean) => void;
    let earlySaveStarted = false;
    const earlySaveGate = new Promise<boolean>((resolve) => {
      resolveEarlySave = resolve;
    });
    const runA = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(runA.spawnImpl);

    const promiseA = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-clean-exit-a",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-clean-exit-a.jsonl"),
      workspaceDir,
      config: cfg,
      prompt: "Quick reply A",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-clean-exit-a",
      onCliSessionId: () => {
        earlySaveStarted = true;
        return earlySaveGate;
      },
    });

    try {
      await waitFor(() => runA.isSpawned());
      const sidA = runA.argv()[runA.argv().indexOf("--session-id") + 1] ?? "";
      const fileA = claudeSessionFilePath(claudeConfigDir, workspaceDir, sidA);
      fs.mkdirSync(path.dirname(fileA), { recursive: true });
      fs.writeFileSync(fileA, `${JSON.stringify({ type: "user", sessionId: sidA })}\n`);
      await waitFor(() => earlySaveStarted);

      runA.finishExit(JSON.stringify({ message: "Finished answer A", session_id: sidA }));
      await Promise.resolve();
      activeRuns?.stopCliRunForSession(sessionKey, "run-clean-exit-a");
      resolveEarlySave(true);

      const resultA = await promiseA;
      expect(resultA.payloads?.[0]?.text).toBe("Finished answer A");
      expect(resultA.meta.aborted).toBeFalsy();
      expect(activeRuns?.peekStoppedCliTurn(sessionKey)).toBeUndefined();
    } finally {
      resolveEarlySave(true);
      runA.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await promiseA.catch(() => undefined);
    }

    // Case B: cancel() is a no-op because the child already exited cleanly before wait() resumed.
    let resolveWaitB!: (result: {
      reason: "exit";
      exitCode: number;
      exitSignal: null;
      durationMs: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      noOutputTimedOut: boolean;
    }) => void;
    const waitB = new Promise<Parameters<typeof resolveWaitB>[0]>((resolve) => {
      resolveWaitB = resolve;
    });
    let spawnedB = false;
    hoisted.supervisorSpawnMock.mockImplementationOnce(() => {
      spawnedB = true;
      return Promise.resolve({
        runId: "sup-clean-exit-b",
        pid: 7777,
        startedAtMs: Date.now(),
        stdin: undefined,
        wait: () => waitB,
        cancel: vi.fn(() => {
          resolveWaitB({
            reason: "exit",
            exitCode: 0,
            exitSignal: null,
            durationMs: 15,
            stdout: JSON.stringify({ message: "Finished answer B", session_id: "sid-clean-b" }),
            stderr: "",
            timedOut: false,
            noOutputTimedOut: false,
          });
        }),
      });
    });

    const promiseB = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-clean-exit-b",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-clean-exit-b.jsonl"),
      workspaceDir,
      config: cfg,
      prompt: "Quick reply B",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-clean-exit-b",
      cliSessionId: "sid-clean-b",
      cliSessionMarked: true,
      onCliSessionId: () => true,
    });

    try {
      await waitFor(() => spawnedB);
      await waitFor(() => activeRuns?.inspectCliTurnForSession(sessionKey).kind === "running_resumable");
      activeRuns?.stopCliRunForSession(sessionKey, "run-clean-exit-b");

      const resultB = await promiseB;
      expect(resultB.payloads?.[0]?.text).toBe("Finished answer B");
      expect(resultB.meta.aborted).toBeFalsy();
      expect(activeRuns?.peekStoppedCliTurn(sessionKey)).toBeUndefined();
    } finally {
      resolveWaitB({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 15,
        stdout: JSON.stringify({ message: "cleanup", session_id: "cleanup" }),
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      });
      await promiseB.catch(() => undefined);
    }
  });

  it("treats a caller that saves no session id as not resumable on fresh and resumed runs", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:no-saver";
    const freshRun = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(freshRun.spawnImpl);

    const freshPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-no-saver-1",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-no-saver-1.jsonl"),
      workspaceDir: tempDir,
      prompt: "No onCliSessionId callback",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-no-saver-1",
    });

    try {
      await waitFor(() => freshRun.isSpawned());
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(activeRuns?.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-no-saver-1",
        provider: "claude-cli",
      });
      freshRun.finishExit(JSON.stringify({ message: "Done", session_id: "sid-no-saver" }));
      await freshPromise;
    } finally {
      freshRun.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await freshPromise.catch(() => undefined);
    }

    const resumedRun = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(resumedRun.spawnImpl);
    const resumedPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-no-saver-2",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-no-saver-2.jsonl"),
      workspaceDir: tempDir,
      prompt: "Resumed without saver",
      allowOperatorStop: true,
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-no-saver-2",
      cliSessionId: "existing-sid",
      cliSessionMarked: true,
    });

    try {
      await waitFor(() => resumedRun.isSpawned());
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(activeRuns?.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-no-saver-2",
        provider: "claude-cli",
      });
      resumedRun.finishExit(JSON.stringify({ message: "Done", session_id: "existing-sid" }));
      await resumedPromise;
    } finally {
      resumedRun.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await resumedPromise.catch(() => undefined);
    }
  });

  it("forwards onCliSessionId, onBeforeRelease, and userRequestText from runClaudeCliAgent", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:claude-wrapper";
    const claudeConfigDir = path.join(tempDir, "claude-wrap-cfg");
    const workspaceDir = path.join(tempDir, "claude-wrap-ws");
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "claude-cli": {
              command: "claude",
              env: { CLAUDE_CONFIG_DIR: claudeConfigDir },
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    const wrapperRun = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(wrapperRun.spawnImpl);

    const savedIds: Array<{ sessionId: string; startedHere: boolean }> = [];
    let beforeReleaseCalled = false;
    const runPromise = runClaudeCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-wrapper-1",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-wrapper-1.jsonl"),
      workspaceDir,
      config: cfg,
      prompt: "[system context]\n\nOriginal request from wrapper",
      userRequestText: "Original request from wrapper",
      allowOperatorStop: true,
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-wrapper-1",
      onCliSessionId: (info) => {
        savedIds.push(info);
        return true;
      },
      onBeforeRelease: () => {
        beforeReleaseCalled = true;
      },
    });

    try {
      await waitFor(() => wrapperRun.isSpawned());
      const sid = wrapperRun.argv()[wrapperRun.argv().indexOf("--session-id") + 1] ?? "";
      const sessionPath = claudeSessionFilePath(claudeConfigDir, workspaceDir, sid);
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(sessionPath, `${JSON.stringify({ type: "user", sessionId: sid })}\n`);

      await waitFor(() => activeRuns?.inspectCliTurnForSession(sessionKey).kind === "running_resumable");
      expect(savedIds).toEqual([{ sessionId: sid, startedHere: true }]);
      expect(activeRuns?.stopCliRunForSession(sessionKey, "run-wrapper-1")).toBe(true);
      await runPromise;
      expect(beforeReleaseCalled).toBe(true);
      expect(activeRuns?.peekStoppedCliTurn(sessionKey, { expectedSessionId: "sess-wrapper-1" })).toMatchObject({
        sessionId: "sess-wrapper-1",
        promptSummary: "Original request from wrapper",
      });
    } finally {
      wrapperRun.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await runPromise.catch(() => undefined);
    }
  });

  it("keeps turns unresumable and refuses operator stop unless allowOperatorStop is opted in", async () => {
    const activeRuns = await loadCliActiveRuns();
    const sessionKey = "agent:main:webchat:opt-in-default";
    const deferred = createDeferredManagedRun();
    hoisted.supervisorSpawnMock.mockImplementationOnce(deferred.spawnImpl);

    const runPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "sess-opt-in-1",
      sessionKey,
      sessionFile: path.join(tempDir, "sess-opt-in-1.jsonl"),
      workspaceDir: tempDir,
      prompt: "Non-opted-in caller",
      provider: "claude-cli",
      model: "opus",
      timeoutMs: 10_000,
      runId: "run-opt-in-1",
      cliSessionId: "existing-opt-in-sid",
      cliSessionMarked: true,
      onCliSessionId: () => true,
    });

    try {
      await waitFor(() => deferred.isSpawned());
      expect(activeRuns?.inspectCliTurnForSession(sessionKey)).toEqual({
        kind: "running_unresumable",
        runId: "run-opt-in-1",
        provider: "claude-cli",
      });
      expect(activeRuns?.stopCliRunForSession(sessionKey, "run-opt-in-1")).toBe(false);
      expect(deferred.cancel).not.toHaveBeenCalled();

      deferred.finishExit(JSON.stringify({ message: "Reply kept without opt-in", session_id: "existing-opt-in-sid" }));
      const result = await runPromise;
      expect(result.payloads?.[0]?.text).toBe("Reply kept without opt-in");
      expect(result.meta.aborted).toBeFalsy();
    } finally {
      deferred.finishExit(JSON.stringify({ message: "cleanup", session_id: "cleanup" }));
      await runPromise.catch(() => undefined);
    }
  });
});

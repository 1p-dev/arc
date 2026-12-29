import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { HOST_RULES_FRAME } from "../plugins/operator-extensions/first-prompt.js";
import { renderHostRuleBlocks } from "../plugins/operator-extensions/host-rules.js";
import type { OperatorExtension } from "../plugins/operator-extensions/load.js";
import {
  FIXTURE_HOST_RULES,
  FIXTURE_STRICT_GUARD,
  writeHostRulesPackage,
} from "../plugins/operator-extensions/package.test-fixtures.js";
import { makeAbortReason } from "./abort-reason.js";
import type { EmbeddedContextFile } from "./pi-embedded-helpers.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

/** The owner's own turn: a command-line model may run for it. */
const OWNER_TURN = { origin: { origin: "operator" as const, passedOn: false } };

let runCliAgent: typeof import("./cli-runner.js").runCliAgent;
let enqueueCliRun: typeof import("./cli-runner/helpers.js").enqueueCliRun;
let resolveCliNoOutputTimeoutMs: typeof import("./cli-runner/helpers.js").resolveCliNoOutputTimeoutMs;

const hoisted = vi.hoisted(() => {
  type BootstrapContext = {
    bootstrapFiles: WorkspaceBootstrapFile[];
    contextFiles: EmbeddedContextFile[];
  };

  return {
    supervisorSpawnMock: vi.fn(),
    deliverSystemSessionInputMock: vi.fn(async (_params: unknown) => ({
      deliveryId: "delivery-1",
      status: "queued",
    })),
    resolveBootstrapContextForRunMock: vi.fn<() => Promise<BootstrapContext>>(async () => ({
      bootstrapFiles: [],
      contextFiles: [],
    })),
    bundleMcpCleanupObserver: undefined as
      | { mcpConfigDir?: string; cleanupCalls: number; onPrepared?: () => void }
      | undefined,
  };
});
const { supervisorSpawnMock, deliverSystemSessionInputMock } = hoisted;

// A package that replaces nano-guard and adds a nano-* skill, as a hosting provider's does.
const packageBase = mkdtempSync(path.join(os.tmpdir(), "cli-runner-package-"));
const acmePackage = writeHostRulesPackage(packageBase);
afterAll(() => rmSync(packageBase, { recursive: true, force: true }));

vi.mock("../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: (...args: unknown[]) => hoisted.supervisorSpawnMock(...args),
    cancel: vi.fn(),
    cancelScope: vi.fn(),
    reconcileOrphans: vi.fn(),
    getRecord: vi.fn(),
  }),
}));

vi.mock("./session-input/system-delivery.js", () => ({
  deliverSystemSessionInput: hoisted.deliverSystemSessionInputMock,
  cancelSystemSessionInput: vi.fn(async () => ({ cancelled: false as const, reason: "missing" as const })),
}));

vi.mock("./bootstrap-files.js", () => ({
  makeBootstrapWarn: () => () => {},
  resolveBootstrapContextForRun: hoisted.resolveBootstrapContextForRunMock,
}));

vi.mock("./cli-runner/bundle-mcp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cli-runner/bundle-mcp.js")>();
  return {
    ...actual,
    prepareCliBundleMcpConfig: async (
      params: Parameters<typeof actual.prepareCliBundleMcpConfig>[0],
    ): ReturnType<typeof actual.prepareCliBundleMcpConfig> => {
      const prepared = await actual.prepareCliBundleMcpConfig(params);
      const observer = hoisted.bundleMcpCleanupObserver;
      if (observer) {
        observer.mcpConfigDir = prepared.mcpConfigDir;
        observer.onPrepared?.();
        if (prepared.cleanup) {
          const originalCleanup = prepared.cleanup;
          return {
            ...prepared,
            cleanup: async () => {
              observer.cleanupCalls += 1;
              await originalCleanup();
            },
          };
        }
      }
      return prepared;
    },
  };
});

type MockRunExit = {
  reason: "manual-cancel" | "overall-timeout" | "no-output-timeout" | "spawn-error" | "signal" | "exit";
  exitCode: number | null;
  exitSignal: NodeJS.Signals | number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  noOutputTimedOut: boolean;
};

function createDeferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createManagedRun(exit: MockRunExit, pid = 1234) {
  return {
    runId: "run-supervisor",
    pid,
    startedAtMs: Date.now(),
    stdin: undefined,
    wait: vi.fn().mockResolvedValue(exit),
    cancel: vi.fn(),
  };
}

describe("runCliAgent with process supervisor", () => {
  beforeEach(async () => {
    vi.resetModules();
    hoisted.supervisorSpawnMock.mockReset();
    hoisted.deliverSystemSessionInputMock.mockClear();
    hoisted.resolveBootstrapContextForRunMock.mockReset().mockResolvedValue({
      bootstrapFiles: [],
      contextFiles: [],
    });
    hoisted.bundleMcpCleanupObserver = undefined;
    ({ runCliAgent } = await import("./cli-runner.js"));
    ({ enqueueCliRun, resolveCliNoOutputTimeoutMs } = await import("./cli-runner/helpers.js"));
  });

  it("runs CLI through supervisor and returns payload", async () => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 50,
        stdout: "ok",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      }),
    );

    const result = await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "hi",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 1_000,
      runId: "run-1",
      cliSessionId: "thread-123",
    });

    expect(result.payloads?.[0]?.text).toBe("ok");
    expect(supervisorSpawnMock).toHaveBeenCalledTimes(1);
    const input = supervisorSpawnMock.mock.calls[0]?.[0] as {
      argv?: string[];
      mode?: string;
      timeoutMs?: number;
      noOutputTimeoutMs?: number;
      replaceExistingScope?: boolean;
      scopeKey?: string;
    };
    expect(input.mode).toBe("child");
    // The backend is spawned as the gateway user: its own command leads argv.
    expect(input.argv?.[0]).toBe("codex");
    expect(input.argv?.join("\n")).toContain("codex");
    expect(input.timeoutMs).toBe(1_000);
    expect(input.noOutputTimeoutMs).toBeGreaterThanOrEqual(1_000);
    expect(input.replaceExistingScope).toBe(true);
    expect(input.scopeKey).toContain("thread-123");
  });

  describe("the host rules in claude-cli's appended system prompt", () => {
    const claudeSystemPrompt = async (packages: OperatorExtension[]): Promise<string> => {
      const { setOperatorExtensionsForTest } = await import("../plugins/operator-extensions/state.js");
      setOperatorExtensionsForTest({ dirs: [], packages, refused: [] });
      supervisorSpawnMock.mockResolvedValueOnce(
        createManagedRun({
          reason: "exit",
          exitCode: 0,
          exitSignal: null,
          durationMs: 50,
          stdout: "ok",
          stderr: "",
          timedOut: false,
          noOutputTimedOut: false,
        }),
      );
      try {
        await runCliAgent({
          turn: OWNER_TURN,
          sessionId: "s1",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          prompt: "hi",
          provider: "claude-cli",
          model: "sonnet",
          timeoutMs: 1_000,
          runId: "run-operator",
        });
      } finally {
        setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
      }
      const spawned = supervisorSpawnMock.mock.calls[0]?.[0] as { argv?: string[] } | undefined;
      const argv = spawned?.argv ?? [];
      expect(argv).toContain("--append-system-prompt");
      return argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
    };

    it("lead it with a package's replacement guard and additions", async () => {
      const systemPrompt = await claudeSystemPrompt([acmePackage]);

      expect(systemPrompt).toContain(`${FIXTURE_HOST_RULES}\n\nTools are disabled in this session.`);
      expect(systemPrompt).not.toContain(acmePackage.root);
    });

    it("carry the bundled guard on an install with no packages", async () => {
      const systemPrompt = await claudeSystemPrompt([]);

      expect(systemPrompt).toContain(`${renderHostRuleBlocks([])}\n\nTools are disabled in this session.`);
      expect(systemPrompt).toContain("## nano-guard/SKILL.md\n\n# Guard rules");
    });
  });

  describe("the host rules on a backend that takes no system prompt", () => {
    const exitOk = (stdout = "ok") =>
      createManagedRun({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 50,
        stdout,
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    const spawnedArgv = (call: number): string[] =>
      (supervisorSpawnMock.mock.calls[call]?.[0] as { argv?: string[] } | undefined)?.argv ?? [];
    const withPackages = async (packages: OperatorExtension[], run: () => Promise<void>) => {
      const { setOperatorExtensionsForTest } = await import("../plugins/operator-extensions/state.js");
      setOperatorExtensionsForTest({ dirs: [], packages, refused: [] });
      try {
        await run();
      } finally {
        setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
      }
    };

    it("leads a new codex-cli session's first prompt with it", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([acmePackage], async () => {
        await runCliAgent({
          turn: OWNER_TURN,
          sessionId: "s1",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          prompt: "hi",
          provider: "codex-cli",
          model: "gpt-5.2-codex",
          timeoutMs: 1_000,
          runId: "run-operator-codex-new",
        });
      });

      const argv = spawnedArgv(0);
      expect(argv).not.toContain("resume");
      const prompt = argv.at(-1) ?? "";
      expect(prompt).toBe(`${HOST_RULES_FRAME}\n\n${FIXTURE_HOST_RULES}\n\n---\n\nhi`);
      expect(prompt).not.toContain(acmePackage.root);
    });

    it("is not sent again when codex-cli resumes the session", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([acmePackage], async () => {
        await runCliAgent({
          turn: OWNER_TURN,
          sessionId: "s1",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          prompt: "hi",
          provider: "codex-cli",
          model: "gpt-5.2-codex",
          timeoutMs: 1_000,
          runId: "run-operator-codex-resume",
          cliSessionId: "thread-123",
        });
      });

      const argv = spawnedArgv(0);
      expect(argv).toContain("resume");
      expect(argv.at(-1)).toBe("hi");
      expect(argv.join("\n")).not.toContain(FIXTURE_STRICT_GUARD);
    });

    it("sends a new codex-cli session the bundled guard alone with no operator packages", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([], async () => {
        await runCliAgent({
          turn: OWNER_TURN,
          sessionId: "s1",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          prompt: "hi",
          provider: "codex-cli",
          model: "gpt-5.2-codex",
          timeoutMs: 1_000,
          runId: "run-operator-codex-none",
        });
      });

      const sent = spawnedArgv(0).at(-1) ?? "";
      expect(sent).toBe(`${HOST_RULES_FRAME}\n\n${renderHostRuleBlocks([])}\n\n---\n\nhi`);
      expect(sent).not.toContain(FIXTURE_STRICT_GUARD);
    });

    it("is carried by the fresh session a session-expired retry starts", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(
        createManagedRun({
          reason: "exit",
          exitCode: 1,
          exitSignal: null,
          durationMs: 150,
          stdout: "",
          stderr: "session expired",
          timedOut: false,
          noOutputTimedOut: false,
        }),
      );
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([acmePackage], async () => {
        await runCliAgent({
          turn: OWNER_TURN,
          sessionId: "s1",
          sessionKey: "agent:main:subagent:operator-retry",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          prompt: "hi",
          provider: "codex-cli",
          model: "gpt-5.2-codex",
          timeoutMs: 1_000,
          runId: "run-operator-codex-retry",
          cliSessionId: "thread-123",
        });
      });

      expect(supervisorSpawnMock).toHaveBeenCalledTimes(2);
      expect(spawnedArgv(0).at(-1)).toBe("hi");
      expect(spawnedArgv(1)).not.toContain("resume");
      expect(spawnedArgv(1).at(-1)).toContain(FIXTURE_HOST_RULES);
    });

    it("stays out of the prompt of a backend whose system prompt carries it (claude-cli)", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([acmePackage], async () => {
        await runCliAgent({
          turn: OWNER_TURN,
          sessionId: "s1",
          sessionFile: "/tmp/session.jsonl",
          workspaceDir: "/tmp",
          prompt: "hi",
          provider: "claude-cli",
          model: "sonnet",
          timeoutMs: 1_000,
          runId: "run-operator-claude-new",
        });
      });

      const argv = spawnedArgv(0);
      const systemPrompt = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
      expect(systemPrompt).toContain(FIXTURE_STRICT_GUARD);
      expect(argv.at(-1)).toBe("hi");
      expect(argv.filter((arg) => arg.includes(FIXTURE_STRICT_GUARD))).toHaveLength(1);
    });
  });

  it("prepends bootstrap warnings to the CLI prompt body", async () => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 50,
        stdout: "ok",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      }),
    );
    hoisted.resolveBootstrapContextForRunMock.mockResolvedValueOnce({
      bootstrapFiles: [
        {
          name: "AGENTS.md",
          path: "/tmp/AGENTS.md",
          content: "A".repeat(200),
          missing: false,
        },
      ],
      contextFiles: [{ path: "AGENTS.md", content: "A".repeat(20) }],
    });

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      config: {
        agents: {
          defaults: {
            bootstrapMaxChars: 50,
            bootstrapTotalMaxChars: 50,
          },
        },
      } satisfies PlayerOneConfig,
      prompt: "hi",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 1_000,
      runId: "run-warning",
      cliSessionId: "thread-123",
    });

    const input = supervisorSpawnMock.mock.calls[0]?.[0] as {
      argv?: string[];
      input?: string;
    };
    const promptCarrier = [input.input ?? "", ...(input.argv ?? [])].join("\n");

    expect(promptCarrier).toContain("[Bootstrap truncation warning]");
    expect(promptCarrier).toContain("- AGENTS.md: 200 raw -> 20 injected");
    expect(promptCarrier).toContain("hi");
  });

  it("fails with timeout when no-output watchdog trips", async () => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "no-output-timeout",
        exitCode: null,
        exitSignal: "SIGKILL",
        durationMs: 200,
        stdout: "",
        stderr: "",
        timedOut: true,
        noOutputTimedOut: true,
      }),
    );

    await expect(
      runCliAgent({
        turn: OWNER_TURN,
        sessionId: "s1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        prompt: "hi",
        provider: "codex-cli",
        model: "gpt-5.2-codex",
        timeoutMs: 1_000,
        runId: "run-2",
        cliSessionId: "thread-123",
      }),
    ).rejects.toThrow("produced no output");
  });

  it("delivers a typed recovery turn on no-output watchdog timeout for session runs", async () => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "no-output-timeout",
        exitCode: null,
        exitSignal: "SIGKILL",
        durationMs: 200,
        stdout: "",
        stderr: "",
        timedOut: true,
        noOutputTimedOut: true,
      }),
    );

    await expect(
      runCliAgent({
        turn: OWNER_TURN,
        sessionId: "s1",
        sessionKey: "agent:main:main",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        prompt: "hi",
        provider: "codex-cli",
        model: "gpt-5.2-codex",
        timeoutMs: 1_000,
        runId: "run-2b",
        cliSessionId: "thread-123",
      }),
    ).rejects.toThrow("produced no output");

    expect(deliverSystemSessionInputMock).toHaveBeenCalledTimes(1);
    expect(deliverSystemSessionInputMock).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      idempotencyKey: "cli-watchdog:run-2b",
      input: expect.objectContaining({
        kind: "system",
        type: "cli-watchdog",
        text: expect.stringContaining("interactive input or an approval prompt"),
      }),
    });
  });

  it("fails with timeout when overall timeout trips", async () => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "overall-timeout",
        exitCode: null,
        exitSignal: "SIGKILL",
        durationMs: 200,
        stdout: "",
        stderr: "",
        timedOut: true,
        noOutputTimedOut: false,
      }),
    );

    await expect(
      runCliAgent({
        turn: OWNER_TURN,
        sessionId: "s1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        prompt: "hi",
        provider: "codex-cli",
        model: "gpt-5.2-codex",
        timeoutMs: 1_000,
        runId: "run-3",
        cliSessionId: "thread-123",
      }),
    ).rejects.toThrow("exceeded timeout");
  });

  it("cancels a running CLI process and preserves the structured abort reason", async () => {
    const exit = createDeferred<MockRunExit>();
    const cancel = vi.fn(() => {
      exit.resolve({
        reason: "manual-cancel",
        exitCode: null,
        exitSignal: "SIGKILL",
        durationMs: 50,
        stdout: "",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      });
    });
    supervisorSpawnMock.mockResolvedValueOnce({
      ...createManagedRun({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 50,
        stdout: "unused",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      }),
      wait: vi.fn(async () => await exit.promise),
      cancel,
    });
    const controller = new AbortController();
    const reason = makeAbortReason("candidate_timeout", "test candidate bound");

    const run = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "hi",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 10_000,
      abortSignal: controller.signal,
      runId: "run-abort-running",
    });
    await vi.waitFor(() => expect(supervisorSpawnMock).toHaveBeenCalledTimes(1));
    controller.abort(reason);

    await expect(run).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith("manual-cancel");
  });

  it("rejects an aborted serialized CLI run before it reaches the process supervisor", async () => {
    const firstExit = createDeferred<MockRunExit>();
    supervisorSpawnMock.mockResolvedValueOnce({
      ...createManagedRun({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 50,
        stdout: "unused",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      }),
      wait: vi.fn(async () => await firstExit.promise),
    });
    const firstRun = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s1",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "first",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 10_000,
      runId: "run-queue-first",
    });
    await vi.waitFor(() => expect(supervisorSpawnMock).toHaveBeenCalledTimes(1));

    const controller = new AbortController();
    const reason = makeAbortReason("candidate_timeout", "queued candidate bound");
    const secondRun = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s2",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "second",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 10_000,
      abortSignal: controller.signal,
      runId: "run-queue-second",
    });
    controller.abort(reason);

    let rejectionTimer: NodeJS.Timeout | undefined;
    try {
      const queuedOutcome = await Promise.race([
        secondRun.then(
          () => undefined,
          (error: unknown) => error,
        ),
        new Promise<symbol>((resolve) => {
          rejectionTimer = setTimeout(() => resolve(Symbol("timeout")), 2_000);
        }),
      ]);
      expect(queuedOutcome).toBe(reason);
      expect(supervisorSpawnMock).toHaveBeenCalledTimes(1);
    } finally {
      if (rejectionTimer) {
        clearTimeout(rejectionTimer);
      }
      firstExit.resolve({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 50,
        stdout: "first complete",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      });
      await firstRun;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(supervisorSpawnMock).toHaveBeenCalledTimes(1);
  });

  it("rethrows the retry failure when session-expired recovery retry also fails", async () => {
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "exit",
        exitCode: 1,
        exitSignal: null,
        durationMs: 150,
        stdout: "",
        stderr: "session expired",
        timedOut: false,
        noOutputTimedOut: false,
      }),
    );
    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "exit",
        exitCode: 1,
        exitSignal: null,
        durationMs: 150,
        stdout: "",
        stderr: "rate limit exceeded",
        timedOut: false,
        noOutputTimedOut: false,
      }),
    );

    await expect(
      runCliAgent({
        turn: OWNER_TURN,
        sessionId: "s1",
        sessionKey: "agent:main:subagent:retry",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        prompt: "hi",
        provider: "codex-cli",
        model: "gpt-5.2-codex",
        timeoutMs: 1_000,
        runId: "run-retry-failure",
        cliSessionId: "thread-123",
      }),
    ).rejects.toThrow("rate limit exceeded");

    expect(supervisorSpawnMock).toHaveBeenCalledTimes(2);
  });

  it("falls back to per-agent workspace when workspaceDir is missing", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-cli-runner-"));
    const fallbackWorkspace = path.join(tempDir, "workspace-main");
    await fs.mkdir(fallbackWorkspace, { recursive: true });
    const cfg = {
      agents: {
        defaults: {
          workspace: fallbackWorkspace,
        },
      },
    } satisfies PlayerOneConfig;

    supervisorSpawnMock.mockResolvedValueOnce(
      createManagedRun({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        durationMs: 25,
        stdout: "ok",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      }),
    );

    try {
      await runCliAgent({
        turn: OWNER_TURN,
        sessionId: "s1",
        sessionKey: "agent:main:subagent:missing-workspace",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: undefined as unknown as string,
        config: cfg,
        prompt: "hi",
        provider: "codex-cli",
        model: "gpt-5.2-codex",
        timeoutMs: 1_000,
        runId: "run-4",
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }

    const input = supervisorSpawnMock.mock.calls[0]?.[0] as { cwd?: string };
    expect(input.cwd).toBe(path.resolve(fallbackWorkspace));
  });

  it("withdraws a queued CLI run before it starts without calling onRunStarted or spawning", async () => {
    const firstEntered = createDeferred<void>();
    const releaseFirst = createDeferred<void>();
    const firstRun = enqueueCliRun("codex-cli", async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
      return "first-done";
    });
    await firstEntered.promise;

    const withdraw = new AbortController();
    const onRunStarted = vi.fn();
    const secondRun = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s-cli-withdraw",
      sessionKey: "agent:main:main",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "queued behind first",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 5_000,
      runId: "run-cli-withdraw",
      withdrawSignal: withdraw.signal,
      onRunStarted,
    });

    // Allow runCliAgent to reach enqueueCliRun and park behind firstRun.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onRunStarted).not.toHaveBeenCalled();
    expect(supervisorSpawnMock).not.toHaveBeenCalled();

    withdraw.abort(new Error("operator takes precedence"));
    await expect(secondRun).rejects.toMatchObject({
      name: "CommandLaneWithdrawnError",
      commandLaneCancelled: true,
    });
    expect(onRunStarted).not.toHaveBeenCalled();
    expect(supervisorSpawnMock).not.toHaveBeenCalled();

    releaseFirst.resolve();
    await expect(firstRun).resolves.toBe("first-done");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onRunStarted).not.toHaveBeenCalled();
    expect(supervisorSpawnMock).not.toHaveBeenCalled();
  });

  it("does not withdraw a CLI run once it has entered the queue slot and called onRunStarted", async () => {
    const spawned = createDeferred<void>();
    const finishExit = createDeferred<MockRunExit>();
    supervisorSpawnMock.mockImplementationOnce(async () => {
      spawned.resolve();
      return {
        runId: "run-supervisor-started",
        pid: 4321,
        startedAtMs: Date.now(),
        stdin: undefined,
        wait: () => finishExit.promise,
        cancel: vi.fn(),
      };
    });

    const withdraw = new AbortController();
    const onRunStarted = vi.fn();
    const runPromise = runCliAgent({
      turn: OWNER_TURN,
      sessionId: "s-cli-started",
      sessionKey: "agent:main:main",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      prompt: "already running",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 5_000,
      runId: "run-cli-started",
      withdrawSignal: withdraw.signal,
      onRunStarted,
    });

    await spawned.promise;
    expect(onRunStarted).toHaveBeenCalledTimes(1);

    withdraw.abort(new Error("operator takes precedence"));
    finishExit.resolve({
      reason: "exit",
      exitCode: 0,
      exitSignal: null,
      durationMs: 10,
      stdout: "finished",
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    });

    const result = await runPromise;
    expect(result.payloads?.[0]?.text).toBe("finished");
  });

  it.each(["after prepareCliBundleMcpConfig", "after resolveBootstrapContextForRun"] as const)(
    "cleans up preparedBackend temp dir when withdrawn %s",
    async (withdrawPoint) => {
      const tempWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "cli-runner-mcp-withdraw-"));
      const mcpConfigPath = path.join(tempWorkspace, "existing-mcp.json");
      await fs.writeFile(
        mcpConfigPath,
        `${JSON.stringify({ mcpServers: { demo: { command: "echo" } } }, null, 2)}\n`,
        "utf-8",
      );
      const withdraw = new AbortController();
      const observer: { mcpConfigDir?: string; cleanupCalls: number; onPrepared?: () => void } = {
        cleanupCalls: 0,
        ...(withdrawPoint === "after prepareCliBundleMcpConfig"
          ? {
              onPrepared: () => {
                withdraw.abort(new Error("operator takes precedence"));
              },
            }
          : {}),
      };
      hoisted.bundleMcpCleanupObserver = observer;
      if (withdrawPoint === "after resolveBootstrapContextForRun") {
        hoisted.resolveBootstrapContextForRunMock.mockImplementationOnce(async () => {
          withdraw.abort(new Error("operator takes precedence"));
          return { bootstrapFiles: [], contextFiles: [] };
        });
      }
      const cfg: PlayerOneConfig = {
        agents: {
          defaults: {
            cliBackends: {
              "claude-cli": {
                command: "claude",
                args: ["--mcp-config", mcpConfigPath, "-p"],
              },
            },
          },
        },
      };

      try {
        await expect(
          runCliAgent({
            turn: OWNER_TURN,
            sessionId: "s-cli-mcp-cleanup",
            sessionKey: "agent:main:main",
            sessionFile: "/tmp/session.jsonl",
            workspaceDir: tempWorkspace,
            config: cfg,
            prompt: "withdrawn before cli exec",
            provider: "claude-cli",
            model: "opus",
            timeoutMs: 5_000,
            runId: "run-cli-mcp-cleanup",
            withdrawSignal: withdraw.signal,
          }),
        ).rejects.toMatchObject({
          name: "CommandLaneWithdrawnError",
          commandLaneCancelled: true,
        });
        expect(observer.cleanupCalls).toBe(1);
        expect(observer.mcpConfigDir).toBeTruthy();
        if (observer.mcpConfigDir) {
          await expect(fs.stat(observer.mcpConfigDir)).rejects.toThrow();
        }
        expect(supervisorSpawnMock).not.toHaveBeenCalled();
      } finally {
        hoisted.bundleMcpCleanupObserver = undefined;
        await fs.rm(tempWorkspace, { recursive: true, force: true });
      }
    },
  );
});

describe("resolveCliNoOutputTimeoutMs", () => {
  it("uses backend-configured resume watchdog override", () => {
    const timeoutMs = resolveCliNoOutputTimeoutMs({
      backend: {
        command: "codex",
        reliability: {
          watchdog: {
            resume: {
              noOutputTimeoutMs: 42_000,
            },
          },
        },
      },
      timeoutMs: 120_000,
      useResume: true,
    });
    expect(timeoutMs).toBe(42_000);
  });
});

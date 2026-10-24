import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { HOST_RULES_FRAME } from "../plugins/operator-extensions/first-prompt.js";
import { makeAbortReason } from "./abort-reason.js";
import type { EmbeddedContextFile } from "./pi-embedded-helpers.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

let runCliAgent: typeof import("./cli-runner.js").runCliAgent;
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
  };
});
const { supervisorSpawnMock, deliverSystemSessionInputMock } = hoisted;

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
}));

vi.mock("./bootstrap-files.js", () => ({
  makeBootstrapWarn: () => () => {},
  resolveBootstrapContextForRun: hoisted.resolveBootstrapContextForRunMock,
}));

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
    ({ runCliAgent } = await import("./cli-runner.js"));
    ({ resolveCliNoOutputTimeoutMs } = await import("./cli-runner/helpers.js"));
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

  it("leads a CLI backend's system prompt with the install's operator extension text", async () => {
    const { setOperatorExtensionsForTest } = await import("../plugins/operator-extensions/state.js");
    setOperatorExtensionsForTest({
      dirs: [],
      packages: [
        {
          id: "acme-cloud",
          version: "1.0.0",
          gatewayRange: ">=0.0.1",
          root: "/etc/1p/extensions/acme-cloud",
          prompt: "No torrents.",
          skillsDir: null,
          skillDataDir: null,
          hasCode: false,
          rangeChecked: true,
        },
      ],
      refused: [],
    });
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
        sessionId: "s1",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        prompt: "hi",
        provider: "claude-cli",
        model: "sonnet",
        timeoutMs: 1_000,
        runId: "run-operator",
      });

      const spawned = supervisorSpawnMock.mock.calls[0]?.[0] as { argv?: string[] } | undefined;
      const argv = spawned?.argv ?? [];
      const systemPrompt = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
      expect(argv).toContain("--append-system-prompt");
      expect(systemPrompt).toContain("## acme-cloud/prompt.md\n\nNo torrents.");
      expect(systemPrompt).not.toContain("/etc/1p/extensions");
    } finally {
      setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
    }
  });

  describe("operator text on a backend that takes no system prompt", () => {
    const acmePackage = {
      id: "acme-cloud",
      version: "1.0.0",
      gatewayRange: ">=0.0.1",
      root: "/etc/1p/extensions/acme-cloud",
      prompt: "No torrents.",
      skillsDir: null,
      skillDataDir: null,
      hasCode: false,
      rangeChecked: true,
    };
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
    const withPackages = async (packages: (typeof acmePackage)[], run: () => Promise<void>) => {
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
      expect(prompt.startsWith(HOST_RULES_FRAME)).toBe(true);
      expect(prompt.indexOf("## nano-guard/SKILL.md")).toBeLessThan(prompt.indexOf("## acme-cloud/prompt.md"));
      expect(prompt).toContain("## acme-cloud/prompt.md\n\nNo torrents.\n\n---\n\nhi");
      expect(prompt.endsWith("hi")).toBe(true);
      expect(prompt).not.toContain("/etc/1p/extensions");
    });

    it("is not sent again when codex-cli resumes the session", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([acmePackage], async () => {
        await runCliAgent({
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
      expect(argv.join("\n")).not.toContain("No torrents.");
    });

    it("sends a new codex-cli session the guard alone with no operator packages", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([], async () => {
        await runCliAgent({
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
      expect(sent).toContain("## nano-guard/SKILL.md");
      expect(sent).not.toContain("prompt.md");
      expect(sent.endsWith("\n\n---\n\nhi")).toBe(true);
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
      expect(spawnedArgv(1).at(-1)).toContain("## acme-cloud/prompt.md\n\nNo torrents.");
    });

    it("stays out of the prompt of a backend whose system prompt carries it (claude-cli)", async () => {
      supervisorSpawnMock.mockResolvedValueOnce(exitOk());
      await withPackages([acmePackage], async () => {
        await runCliAgent({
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
      expect(systemPrompt).toContain("No torrents.");
      expect(argv.at(-1)).toBe("hi");
      expect(argv.filter((arg) => arg.includes("No torrents."))).toHaveLength(1);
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

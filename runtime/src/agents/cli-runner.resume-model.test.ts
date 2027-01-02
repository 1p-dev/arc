import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { runCliAgent } from "./cli-runner.js";
import type { EmbeddedContextFile } from "./pi-embedded-helpers.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

const OWNER_TURN = { origin: { origin: "operator" as const, passedOn: false } };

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

function createManagedExit(stdout: string) {
  return {
    runId: "run-supervisor",
    pid: 4321,
    startedAtMs: Date.now(),
    stdin: undefined,
    wait: vi.fn().mockResolvedValue({
      reason: "exit",
      exitCode: 0,
      exitSignal: null,
      durationMs: 25,
      stdout,
      stderr: "",
      timedOut: false,
      noOutputTimedOut: false,
    }),
    cancel: vi.fn(),
  };
}

function spawnedArgv(callIndex = 0): string[] {
  const input = hoisted.supervisorSpawnMock.mock.calls[callIndex]?.[0] as { argv?: string[] } | undefined;
  return input?.argv ?? [];
}

describe("command-line backend resume arguments and model flag", () => {
  beforeEach(() => {
    hoisted.supervisorSpawnMock.mockReset();
    hoisted.resolveBootstrapContextForRunMock.mockReset().mockResolvedValue({
      bootstrapFiles: [],
      contextFiles: [],
    });
  });

  it("places codex --color and --sandbox before resume and passes --model on resume", async () => {
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("resumed codex answer"));

    const result = await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-codex-resume",
      sessionFile: "/tmp/session-codex-resume.jsonl",
      workspaceDir: "/tmp",
      prompt: "continue",
      provider: "codex-cli",
      model: "gpt-5.2-codex",
      timeoutMs: 5_000,
      runId: "run-codex-resume-1",
      cliSessionId: "11111111-1111-4111-8111-111111111111",
    });

    expect(result.payloads?.[0]?.text).toBe("resumed codex answer");
    const argv = spawnedArgv(0);
    expect(argv).toEqual([
      "codex",
      "exec",
      "--color",
      "never",
      "--sandbox",
      "workspace-write",
      "resume",
      "11111111-1111-4111-8111-111111111111",
      "--skip-git-repo-check",
      "--model",
      "gpt-5.2-codex",
      "continue",
    ]);
    expect(argv.indexOf("--color")).toBeLessThan(argv.indexOf("resume"));
    expect(argv.indexOf("--sandbox")).toBeLessThan(argv.indexOf("resume"));
    expect(argv.indexOf("--model")).toBeLessThan(argv.lastIndexOf("continue"));
  });

  it("passes --model on claude-cli resume while omitting --session-id and system prompt", async () => {
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(
      createManagedExit(JSON.stringify({ message: "resumed claude answer", session_id: "claude-sid-1" })),
    );

    const result = await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-claude-resume",
      sessionFile: "/tmp/session-claude-resume.jsonl",
      workspaceDir: "/tmp",
      prompt: "continue on sonnet",
      provider: "claude-cli",
      model: "sonnet",
      timeoutMs: 5_000,
      runId: "run-claude-resume-1",
      cliSessionId: "claude-sid-1",
    });

    expect(result.payloads?.[0]?.text).toBe("resumed claude answer");
    const argv = spawnedArgv(0);
    expect(argv).toEqual([
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "bypassPermissions",
      "--resume",
      "claude-sid-1",
      "--model",
      "sonnet",
      "continue on sonnet",
    ]);
    expect(argv).not.toContain("--session-id");
    expect(argv).not.toContain("--append-system-prompt");
  });

  it("passes --model on custom resumeArgs unless already specified", async () => {
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("ok-appended"));
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("ok-space"));
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("ok-equals"));

    const cfgWithoutModel = {
      agents: {
        defaults: {
          cliBackends: {
            "custom-cli": {
              command: "custom-cli",
              args: ["run"],
              resumeArgs: ["resume", "{sessionId}"],
              modelArg: "--model",
              output: "text",
              input: "arg",
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-custom-append",
      sessionFile: "/tmp/session-custom-append.jsonl",
      workspaceDir: "/tmp",
      config: cfgWithoutModel,
      prompt: "hi",
      provider: "custom-cli",
      model: "chosen-model",
      timeoutMs: 5_000,
      runId: "run-custom-append",
      cliSessionId: "custom-sid-0",
    });

    expect(spawnedArgv(0)).toEqual(["custom-cli", "resume", "custom-sid-0", "--model", "chosen-model", "hi"]);

    const cfgWithSpace = {
      agents: {
        defaults: {
          cliBackends: {
            "custom-cli": {
              command: "custom-cli",
              args: ["run"],
              resumeArgs: ["resume", "{sessionId}", "--model", "pinned-model"],
              modelArg: "--model",
              output: "text",
              input: "arg",
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-custom-space",
      sessionFile: "/tmp/session-custom-space.jsonl",
      workspaceDir: "/tmp",
      config: cfgWithSpace,
      prompt: "hi",
      provider: "custom-cli",
      model: "other-model",
      timeoutMs: 5_000,
      runId: "run-custom-space",
      cliSessionId: "custom-sid-1",
    });

    expect(spawnedArgv(1)).toEqual(["custom-cli", "resume", "custom-sid-1", "--model", "pinned-model", "hi"]);

    const cfgWithEquals = {
      agents: {
        defaults: {
          cliBackends: {
            "custom-cli": {
              command: "custom-cli",
              args: ["run"],
              resumeArgs: ["resume", "{sessionId}", "--model=pinned-model"],
              modelArg: "--model",
              output: "text",
              input: "arg",
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-custom-equals",
      sessionFile: "/tmp/session-custom-equals.jsonl",
      workspaceDir: "/tmp",
      config: cfgWithEquals,
      prompt: "hi",
      provider: "custom-cli",
      model: "other-model",
      timeoutMs: 5_000,
      runId: "run-custom-equals",
      cliSessionId: "custom-sid-2",
    });

    expect(spawnedArgv(2)).toEqual(["custom-cli", "resume", "custom-sid-2", "--model=pinned-model", "hi"]);
  });

  it("still appends the chosen model on fresh turns even when args already includes --model", async () => {
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(
      createManagedExit(JSON.stringify({ message: "fresh sonnet answer", session_id: "claude-fresh-1" })),
    );

    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "claude-cli": {
              command: "claude",
              args: ["-p", "--model", "opus"],
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    const result = await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-claude-fresh-override",
      sessionFile: "/tmp/session-claude-fresh-override.jsonl",
      workspaceDir: "/tmp",
      config: cfg,
      prompt: "hello fresh",
      provider: "claude-cli",
      model: "sonnet",
      timeoutMs: 5_000,
      runId: "run-claude-fresh-override",
    });

    expect(result.payloads?.[0]?.text).toBe("fresh sonnet answer");
    const argv = spawnedArgv(0);
    expect(argv.slice(0, 6)).toEqual(["claude", "-p", "--model", "opus", "--model", "sonnet"]);
    expect(argv.at(-1)).toBe("hello fresh");
  });

  it("treats -m and --model as the same flag on resume so neither is duplicated", async () => {
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("codex-short-space"));
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("codex-short-equals"));
    hoisted.supervisorSpawnMock.mockResolvedValueOnce(createManagedExit("custom-long-with-short-modelArg"));

    const codexShortSpace = {
      agents: {
        defaults: {
          cliBackends: {
            "codex-cli": {
              command: "codex",
              resumeArgs: [
                "exec",
                "--color",
                "never",
                "--sandbox",
                "workspace-write",
                "resume",
                "{sessionId}",
                "-m",
                "gpt-5.2-codex",
                "--skip-git-repo-check",
              ],
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-codex-short-space",
      sessionFile: "/tmp/session-codex-short-space.jsonl",
      workspaceDir: "/tmp",
      config: codexShortSpace,
      prompt: "continue",
      provider: "codex-cli",
      model: "gpt-5.3-codex",
      timeoutMs: 5_000,
      runId: "run-codex-short-space",
      cliSessionId: "11111111-1111-4111-8111-111111111112",
    });

    expect(spawnedArgv(0)).toEqual([
      "codex",
      "exec",
      "--color",
      "never",
      "--sandbox",
      "workspace-write",
      "resume",
      "11111111-1111-4111-8111-111111111112",
      "-m",
      "gpt-5.2-codex",
      "--skip-git-repo-check",
      "continue",
    ]);

    const codexShortEquals = {
      agents: {
        defaults: {
          cliBackends: {
            "codex-cli": {
              command: "codex",
              resumeArgs: [
                "exec",
                "--color",
                "never",
                "--sandbox",
                "workspace-write",
                "resume",
                "{sessionId}",
                "-m=gpt-5.2-codex",
                "--skip-git-repo-check",
              ],
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-codex-short-equals",
      sessionFile: "/tmp/session-codex-short-equals.jsonl",
      workspaceDir: "/tmp",
      config: codexShortEquals,
      prompt: "continue",
      provider: "codex-cli",
      model: "gpt-5.3-codex",
      timeoutMs: 5_000,
      runId: "run-codex-short-equals",
      cliSessionId: "11111111-1111-4111-8111-111111111113",
    });

    expect(spawnedArgv(1)).toEqual([
      "codex",
      "exec",
      "--color",
      "never",
      "--sandbox",
      "workspace-write",
      "resume",
      "11111111-1111-4111-8111-111111111113",
      "-m=gpt-5.2-codex",
      "--skip-git-repo-check",
      "continue",
    ]);

    const customLongWithShortModelArg = {
      agents: {
        defaults: {
          cliBackends: {
            "custom-short": {
              command: "custom-short",
              args: ["run"],
              resumeArgs: ["resume", "{sessionId}", "--model", "pinned-long"],
              modelArg: "-m",
              output: "text",
              input: "arg",
            },
          },
        },
      },
    } satisfies PlayerOneConfig;

    await runCliAgent({
      turn: OWNER_TURN,
      sessionId: "session-custom-short-modelArg",
      sessionFile: "/tmp/session-custom-short-modelArg.jsonl",
      workspaceDir: "/tmp",
      config: customLongWithShortModelArg,
      prompt: "continue",
      provider: "custom-short",
      model: "other-model",
      timeoutMs: 5_000,
      runId: "run-custom-short-modelArg",
      cliSessionId: "custom-sid-short",
    });

    expect(spawnedArgv(2)).toEqual([
      "custom-short",
      "resume",
      "custom-sid-short",
      "--model",
      "pinned-long",
      "continue",
    ]);
  });
});

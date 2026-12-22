import { beforeEach, describe, expect, it, vi } from "vitest";

const { createPtyAdapterMock } = vi.hoisted(() => ({
  createPtyAdapterMock: vi.fn(),
}));

vi.mock("../../agents/shell-utils.js", () => ({
  getShellConfig: () => ({ shell: "sh", args: ["-c"] }),
}));

vi.mock("./adapters/pty.js", () => ({
  createPtyAdapter: (...args: unknown[]) => createPtyAdapterMock(...args),
}));

function createStubPtyAdapter() {
  return {
    pid: 1234,
    stdin: undefined,
    onStdout: (_listener: (chunk: string) => void) => {
      // no-op
    },
    onStderr: (_listener: (chunk: string) => void) => {
      // no-op
    },
    wait: async () => ({ code: 0, signal: null }),
    kill: (_signal?: NodeJS.Signals) => {
      // no-op
    },
    dispose: () => {
      // no-op
    },
  };
}

describe("process supervisor PTY command contract", () => {
  let createProcessSupervisor: typeof import("./supervisor.js").createProcessSupervisor;

  beforeEach(async () => {
    vi.resetModules();
    ({ createProcessSupervisor } = await import("./supervisor.js"));
    createPtyAdapterMock.mockClear();
  });

  it("passes PTY command verbatim to shell args", async () => {
    createPtyAdapterMock.mockResolvedValue(createStubPtyAdapter());
    const supervisor = createProcessSupervisor();
    const command = `printf '%s\\n' "a b" && printf '%s\\n' '$HOME'`;

    const run = await supervisor.spawn({
      sessionId: "s1",
      backendId: "test",
      mode: "pty",
      ptyCommand: command,
      timeoutMs: 1_000,
    });
    const exit = await run.wait();

    expect(exit.reason).toBe("exit");
    expect(createPtyAdapterMock).toHaveBeenCalledTimes(1);
    const params = createPtyAdapterMock.mock.calls[0]?.[0] as { args?: string[] };
    expect(params.args).toEqual(["-c", command]);
  });

  it("rejects empty PTY command", async () => {
    createPtyAdapterMock.mockResolvedValue(createStubPtyAdapter());
    const supervisor = createProcessSupervisor();

    await expect(
      supervisor.spawn({
        sessionId: "s1",
        backendId: "test",
        mode: "pty",
        ptyCommand: "   ",
      }),
    ).rejects.toThrow("PTY command cannot be empty");
    expect(createPtyAdapterMock).not.toHaveBeenCalled();
  });

  it("uses ptyArgv override when wrapping PTY execution in a systemd scope", async () => {
    createPtyAdapterMock.mockResolvedValue(createStubPtyAdapter());
    const supervisor = createProcessSupervisor();
    const ptyArgv = ["systemd-run", "--user", "--scope", "--quiet", "--", "sh", "-c", "echo scoped"];

    const run = await supervisor.spawn({
      sessionId: "s1",
      backendId: "exec-host",
      mode: "pty",
      ptyCommand: "echo scoped",
      ptyArgv,
      systemdScopeUnit: "player-one-exec-s1-abcd1234.scope",
    });
    const exit = await run.wait();

    expect(exit.reason).toBe("exit");
    expect(createPtyAdapterMock).toHaveBeenCalledTimes(1);
    const params = createPtyAdapterMock.mock.calls[0]?.[0] as { shell?: string; args?: string[] };
    expect(params.shell).toBe("systemd-run");
    expect(params.args).toEqual(["--user", "--scope", "--quiet", "--", "sh", "-c", "echo scoped"]);
  });

  it("stops scoped runs strictly by unit name on stopScopedRuns without calling adapter.kill", async () => {
    const waiter: { resolve?: (v: { code: number | null; signal: NodeJS.Signals | null }) => void } = {};
    const killSpy = vi.fn();
    createPtyAdapterMock.mockResolvedValue({
      ...createStubPtyAdapter(),
      wait: () =>
        new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          waiter.resolve = resolve;
        }),
      kill: killSpy,
    });
    const stopScopeSpy = vi.fn(async () => true);
    const supervisor = createProcessSupervisor();

    const run = await supervisor.spawn({
      sessionId: "s1",
      backendId: "exec-host",
      mode: "pty",
      ptyCommand: "sleep 60",
      systemdScopeUnit: "player-one-exec-s1-deadbeef.scope",
      stopSystemdScope: stopScopeSpy,
    });

    const stopped = await supervisor.stopScopedRuns({ waitMs: 500 });
    expect(stopped).toEqual(["player-one-exec-s1-deadbeef.scope"]);
    expect(stopScopeSpy).toHaveBeenCalledTimes(1);
    expect(stopScopeSpy).toHaveBeenCalledWith("player-one-exec-s1-deadbeef.scope");
    // Ops audit invariant: shutdown stops by unit, never by PID/PGID killProcessTree.
    expect(killSpy).not.toHaveBeenCalled();

    waiter.resolve?.({ code: null, signal: "SIGTERM" });
    const exit = await run.wait();
    expect(exit.reason).toBe("manual-cancel");
  });
});

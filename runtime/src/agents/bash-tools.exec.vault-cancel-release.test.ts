import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  findVaultCommandRefs: vi.fn((): string[] => ["item-1"]),
  prepareAgentExecVaultReferenceUse: vi.fn(),
  releaseAgentExecVaultUse: vi.fn(),
}));

vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

vi.mock("../infra/exec-systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-systemd-scope.js")>()),
  probeExecSystemdScopeAvailability: () => ({
    available: false as const,
    reason: "disabled-in-unit-test",
    warnOnSkip: false,
  }),
}));

vi.mock("../infra/exec-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/exec-runtime.js")>()),
  prepareAgentExecRuntime: vi.fn(
    async (input: {
      command: string;
      workdir: string;
      env: Record<string, string>;
      usePty: boolean;
      shell: { command: string; args: string[] };
      augmentEnvironment?: (params: {
        env: Record<string, string>;
        runtimeIdentity: string;
        runtimeUid: number;
      }) => Promise<Record<string, string>>;
    }) => {
      const env = input.augmentEnvironment
        ? await input.augmentEnvironment({
            env: { ...input.env },
            runtimeIdentity: "uid:1000",
            runtimeUid: 1000,
          })
        : { ...input.env };
      const runnable = input.command.replace(/^player-one-vault\s+env\s+\S+\s+--\s+/u, "");
      return {
        command: runnable,
        argv: [input.shell.command, ...input.shell.args, runnable],
        workdir: input.workdir,
        env,
        usePty: input.usePty,
      };
    },
  ),
}));

vi.mock("../vault/agent-exec-use.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../vault/agent-exec-use.js")>()),
  findVaultCommandRefs: runtimeMocks.findVaultCommandRefs,
  prepareAgentExecVaultReferenceUse: runtimeMocks.prepareAgentExecVaultReferenceUse,
  releaseAgentExecVaultUse: runtimeMocks.releaseAgentExecVaultUse,
}));

vi.mock("./session-input/system-delivery.js", () => ({
  deliverSystemSessionInput: vi.fn(async () => ({ status: "queued" as const })),
  cancelSystemSessionInput: vi.fn(async () => ({ cancelled: false as const, reason: "missing" as const })),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

import { createProcessSupervisor, getProcessSupervisor } from "../process/supervisor/index.js";
import { endProcessSession } from "./bash-process-end.js";
import { markBackgroundCommandsOfSession } from "./bash-process-halt.js";
import { getSession, resetProcessRegistryForTests } from "./bash-process-registry.js";
import { resetExecWakeBudgetsForTests } from "./bash-tools.exec-runtime.js";
import { createExecTool } from "./bash-tools.exec.js";
import { resetDurableWakeLedgerForTests, setDurableWakeLedgerPathForTests } from "./durable-wake-ledger.js";

const SESSION_KEY = "agent:worker-a:test:vault-cancel-release";
const HALT = { haltedAt: Date.UTC(2026, 11, 29, 12, 0, 0), haltedBy: "agent:main:subagent:lead" };

function killQuietly(pid: number) {
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.runIf(process.platform !== "win32")("exec Vault session release on command cancellation", () => {
  let dir = "";
  let holdScript = "";
  let spawnScript = "";
  let waitGateScript = "";
  const daemonPids: number[] = [];
  const startedSessionIds: string[] = [];
  let nextVaultSession = 0;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-exec-vault-cancel-"));
    holdScript = path.join(dir, "hold-open.mjs");
    spawnScript = path.join(dir, "spawn-detached.mjs");
    waitGateScript = path.join(dir, "wait-gate.mjs");
    // The detached grandchild writes its own pid once it has started in its own
    // session, and keeps inherited stdout/stderr open until cleaned up.
    fs.writeFileSync(
      holdScript,
      `import fs from "node:fs";
fs.writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => {}, 30_000);
`,
      "utf8",
    );
    fs.writeFileSync(
      spawnScript,
      `import { spawn } from "node:child_process";
if (process.argv[4] === "mid") {
  const grandchild = spawn(process.execPath, [process.argv[2], process.argv[3]], {
    detached: true,
    stdio: ["ignore", 1, 2],
  });
  grandchild.unref();
  process.exit(0);
}
spawn(process.execPath, [process.argv[1], process.argv[2], process.argv[3], "mid"], {
  stdio: ["ignore", 1, 2],
});
setTimeout(() => {}, 30_000);
`,
      "utf8",
    );
    fs.writeFileSync(
      waitGateScript,
      `import fs from "node:fs";
fs.writeFileSync(process.argv[2], "ready");
const tick = () => {
  if (fs.existsSync(process.argv[3])) process.exit(0);
  setTimeout(tick, 20);
};
tick();
`,
      "utf8",
    );
    setDurableWakeLedgerPathForTests(path.join(dir, "wakes.json"));
    resetExecWakeBudgetsForTests();
    nextVaultSession = 0;
    runtimeMocks.findVaultCommandRefs.mockReset();
    runtimeMocks.findVaultCommandRefs.mockReturnValue(["item-1"]);
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockReset();
    runtimeMocks.prepareAgentExecVaultReferenceUse.mockImplementation(async () => {
      nextVaultSession += 1;
      const sessionId = `vault-session-${nextVaultSession}`;
      return {
        bindingId: `binding-${nextVaultSession}`,
        sessionId,
        bindingIds: [`binding-${nextVaultSession}`],
        sessionIds: [sessionId],
        environment: {
          PLAYER_ONE_VAULT_REF_CAPABILITIES: JSON.stringify({ "item-1": `cap-${nextVaultSession}` }),
        },
      };
    });
    runtimeMocks.releaseAgentExecVaultUse.mockReset();
    runtimeMocks.releaseAgentExecVaultUse.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    const ids = startedSessionIds.splice(0);
    for (const id of ids) {
      const pid = getSession(id)?.pid;
      if (pid) {
        killQuietly(-pid);
        killQuietly(pid);
      }
    }
    for (const pid of daemonPids.splice(0)) {
      killQuietly(pid);
    }
    const supervisor = getProcessSupervisor();
    if (ids.length > 0) {
      await expect
        .poll(() => ids.every((id) => supervisor.getRecord(id)?.state === "exited"), {
          timeout: 3_000,
          interval: 20,
        })
        .toBe(true);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    resetProcessRegistryForTests();
    resetDurableWakeLedgerForTests();
    setDurableWakeLedgerPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function readDaemonPid(pidFile: string): Promise<number> {
    let pid = 0;
    await expect
      .poll(
        () => {
          try {
            const raw = fs.readFileSync(pidFile, "utf8").trim();
            const parsed = Number.parseInt(raw, 10);
            if (Number.isFinite(parsed) && parsed > 0) {
              pid = parsed;
              return true;
            }
          } catch {
            // Waiting for detached grandchild to write its pid.
          }
          return false;
        },
        { timeout: 5_000, interval: 20 },
      )
      .toBe(true);
    daemonPids.push(pid);
    return pid;
  }

  function makeTool(allowBackground = true) {
    return createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      agentId: "worker-a",
      sessionKey: SESSION_KEY,
      cwd: dir,
      allowBackground,
    });
  }

  function commandWithDetachedChild(pidFile: string): string {
    return `player-one-vault env TOKEN=vault:{item-1} -- ${process.execPath} ${spawnScript} ${holdScript} ${pidFile}`;
  }

  it("releases the Vault session promptly on timeout even when a detached process keeps output open", async () => {
    const pidFile = path.join(dir, "timeout-daemon.pid");
    const tool = makeTool(true);
    const result = await tool.execute("timeout-case", {
      command: commandWithDetachedChild(pidFile),
      yieldMs: 20,
      timeout: 1,
    });
    const sessionId = (result.details as { sessionId?: string })?.sessionId;
    expect(sessionId).toBeTruthy();
    startedSessionIds.push(sessionId!);

    const daemonPid = await readDaemonPid(pidFile);
    expect(runtimeMocks.releaseAgentExecVaultUse).not.toHaveBeenCalled();

    await expect
      .poll(() => runtimeMocks.releaseAgentExecVaultUse.mock.calls.length, { timeout: 3_000, interval: 20 })
      .toBe(1);
    expect(isAlive(daemonPid)).toBe(true);
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["vault-session-1"], agentId: "worker-a" }),
    );
  });

  it("releases the Vault session promptly on foreground abort even when a detached process keeps output open", async () => {
    const pidFile = path.join(dir, "abort-daemon.pid");
    const tool = makeTool(false);
    const controller = new AbortController();
    const pending = tool.execute("abort-case", { command: commandWithDetachedChild(pidFile) }, controller.signal);

    const daemonPid = await readDaemonPid(pidFile);
    expect(runtimeMocks.releaseAgentExecVaultUse).not.toHaveBeenCalled();

    controller.abort();

    await expect
      .poll(() => runtimeMocks.releaseAgentExecVaultUse.mock.calls.length, { timeout: 2_000, interval: 20 })
      .toBe(1);
    expect(isAlive(daemonPid)).toBe(true);
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["vault-session-1"], agentId: "worker-a" }),
    );

    killQuietly(daemonPid);
    await pending;
    // Exit settlement after a successful cancel cleanup must not double-release.
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledTimes(1);
  });

  it("retries Vault session release on exit if the cancellation cleanup failed", async () => {
    const pidFile = path.join(dir, "retry-daemon.pid");
    runtimeMocks.releaseAgentExecVaultUse
      .mockRejectedValueOnce(new Error("transient broker error"))
      .mockResolvedValueOnce(undefined);
    const tool = makeTool(false);
    const controller = new AbortController();
    const pending = tool.execute("retry-case", { command: commandWithDetachedChild(pidFile) }, controller.signal);

    const daemonPid = await readDaemonPid(pidFile);
    controller.abort();

    await expect
      .poll(() => runtimeMocks.releaseAgentExecVaultUse.mock.calls.length, { timeout: 2_000, interval: 20 })
      .toBe(1);
    expect(isAlive(daemonPid)).toBe(true);

    killQuietly(daemonPid);
    await pending;
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledTimes(2);
  });

  it("does not invoke onCancel or overwrite exited state when cancel arrives after normal exit", async () => {
    const supervisor = createProcessSupervisor();
    const onCancel = vi.fn();
    const managed = await supervisor.spawn({
      runId: "post-exit-cancel-run",
      sessionId: SESSION_KEY,
      backendId: "exec-host",
      mode: "child",
      argv: [process.execPath, "-e", "process.exit(0)"],
      onCancel,
    });
    const exit = await managed.wait();
    expect(exit.reason).toBe("exit");
    expect(supervisor.getRecord("post-exit-cancel-run")?.state).toBe("exited");

    managed.cancel("manual-cancel");
    expect(onCancel).not.toHaveBeenCalled();
    expect(supervisor.getRecord("post-exit-cancel-run")?.state).toBe("exited");
  });

  it("releases the Vault session promptly on process kill even when a detached process keeps output open", async () => {
    const pidFile = path.join(dir, "kill-daemon.pid");
    const tool = makeTool(true);
    const result = await tool.execute("kill-case", {
      command: commandWithDetachedChild(pidFile),
      yieldMs: 20,
    });
    const sessionId = (result.details as { sessionId?: string })?.sessionId;
    expect(sessionId).toBeTruthy();
    startedSessionIds.push(sessionId!);

    const daemonPid = await readDaemonPid(pidFile);
    expect(runtimeMocks.releaseAgentExecVaultUse).not.toHaveBeenCalled();

    const stopOutcome = await endProcessSession(sessionId!, getSession(sessionId!), { confirmMs: 300 });
    expect(stopOutcome).toEqual({ ended: false, reason: "not-confirmed" });
    expect(isAlive(daemonPid)).toBe(true);

    await expect
      .poll(() => runtimeMocks.releaseAgentExecVaultUse.mock.calls.length, { timeout: 2_000, interval: 20 })
      .toBe(1);
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["vault-session-1"], agentId: "worker-a" }),
    );
  });

  it("releases the Vault session promptly on manager halt even when a detached process keeps output open", async () => {
    const pidFile = path.join(dir, "halt-daemon.pid");
    const tool = makeTool(true);
    const result = await tool.execute("halt-case", {
      command: commandWithDetachedChild(pidFile),
      yieldMs: 20,
    });
    const sessionId = (result.details as { sessionId?: string })?.sessionId;
    expect(sessionId).toBeTruthy();
    startedSessionIds.push(sessionId!);

    const daemonPid = await readDaemonPid(pidFile);
    expect(runtimeMocks.releaseAgentExecVaultUse).not.toHaveBeenCalled();

    const report = await markBackgroundCommandsOfSession(SESSION_KEY, HALT, { confirmMs: 300 }).end();
    expect(report).toEqual({ ended: [], notEnded: [sessionId!] });
    expect(isAlive(daemonPid)).toBe(true);

    await expect
      .poll(() => runtimeMocks.releaseAgentExecVaultUse.mock.calls.length, { timeout: 2_000, interval: 20 })
      .toBe(1);
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["vault-session-1"], agentId: "worker-a" }),
    );
  });

  it("keeps the Vault session open while normal foreground and background commands run, then releases it once on exit", async () => {
    const tool = makeTool(true);
    const gateFile = path.join(dir, "release.gate");
    const readyFile = path.join(dir, "ready.flag");
    const controller = new AbortController();

    const background = await tool.execute(
      "bg-normal",
      {
        command: `player-one-vault env TOKEN=vault:{item-1} -- ${process.execPath} ${waitGateScript} ${readyFile} ${gateFile}`,
        yieldMs: 20,
      },
      controller.signal,
    );
    const sessionId = (background.details as { sessionId?: string })?.sessionId;
    expect(sessionId).toBeTruthy();
    startedSessionIds.push(sessionId!);

    await expect.poll(() => fs.existsSync(readyFile), { timeout: 5_000, interval: 20 }).toBe(true);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(runtimeMocks.releaseAgentExecVaultUse).not.toHaveBeenCalled();

    fs.writeFileSync(gateFile, "go", "utf8");
    await expect
      .poll(() => runtimeMocks.releaseAgentExecVaultUse.mock.calls.length, { timeout: 5_000, interval: 20 })
      .toBe(1);

    await tool.execute("fg-normal", {
      command: "player-one-vault env TOKEN=vault:{item-1} -- true",
      yieldMs: 5_000,
    });
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenCalledTimes(2);
    expect(runtimeMocks.releaseAgentExecVaultUse).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionIds: ["vault-session-2"], agentId: "worker-a" }),
    );
  });
});

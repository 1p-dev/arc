/**
 * The process-inspection gate, at the tool boundary rather than inside the
 * gateway allowlist.
 *
 * Finding 1 of the 0.3.206 integration probe on mai: three inspection commands
 * (`cat /proc/1/environ`, `cat /proc/1/cmdline`, `strace -p 1`) ran unrefused
 * from an unsandboxed agent and raised zero capability requests, while the
 * detector said `detected: true` for all three and the refusal string was in
 * the deployed bundle.
 *
 * The cause is not the detector and not the grant check. It is the host the
 * command nominally resolves. An agent with no sandbox runtime keeps the
 * implicit host `sandbox`, degrades to the gateway host with a warning
 * ("no sandbox runtime is available for this session, so this command ran on
 * the gateway host") and therefore never enters the `host === "gateway"` branch
 * where `processGatewayAllowlist` -- and, before this fix, the gate -- lives.
 * Every non-main agent on mai is in that state, so B2 protected nobody there.
 *
 * These cases pin the rule by what the command actually gets: a jail, or the
 * gateway host. Not the label on the host.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

const { registerAgentExecProcessInspectionHandler } = await import("../vault/agent-exec-use.js");
type InspectionHandler = Parameters<typeof registerAgentExecProcessInspectionHandler>[0];
const { PROCESS_INSPECTION_REFUSAL } = await import("./bash-tools.exec-host-gateway.js");
const { createExecTool } = await import("./bash-tools.exec.js");

/** The exact shape the probe ran, from the agent's own transcript. */
const READ_ANOTHER_PROCESS = "cat /proc/1/cmdline";
/** The same shape with nothing to gate, so the harness proves the path runs. */
const HARMLESS = "echo probe-int1-control";

/**
 * What the tool did with the command, in one string: the refusal, another
 * error, or the run. Nothing here mocks the spawn -- an ungated command really
 * runs, which is the whole of what the probe observed.
 */
async function outcome(
  tool: ReturnType<typeof createExecTool>,
  id: string,
  args: Record<string, unknown>,
): Promise<string> {
  try {
    const result = await tool.execute(id, args as never);
    return `ran: ${JSON.stringify(result.details)}`;
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
}

let workspaceDir = "";
let stateDir = "";
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;

describe("the process inspection gate follows where the command runs", () => {
  let dispose: (() => void) | undefined;
  let handler: ReturnType<typeof vi.fn<InspectionHandler>>;

  beforeEach(async () => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-inspection-gate-"));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    delete process.env.PLAYER_ONE_STATE_DIR;
    stateDir = path.join(tempDir, ".1p");
    workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(path.join(stateDir, "projects", "demo"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "notes.md"), "messy notes\n");
    await fs.writeFile(path.join(stateDir, "projects", "demo", "todo.md"), "tidy up\n");

    handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousUserProfile;
    }
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
  });

  /**
   * mai's shape: sandboxing is the default for this session, no sandbox runtime
   * is behind it, and no `tools.exec.host` was ever set. This is the case the
   * probe found running unrefused.
   */
  function sandboxDefaultedWithoutRuntime() {
    return createExecTool({
      agentId: "agent-test-1",
      cwd: workspaceDir,
      sessionKey: "agent:agent-test-1:probe-int1-b2",
      security: "full",
      ask: "off",
    } as never);
  }

  /** The same agent with a jail actually behind it. */
  function trulySandboxed() {
    return createExecTool({
      agentId: "agent-test-1",
      cwd: workspaceDir,
      sessionKey: "agent:agent-test-1:probe-int1-b2",
      security: "full",
      ask: "off",
      sandbox: {
        containerName: "player-one-sandbox-agent-test-1",
        workspaceDir,
        containerWorkdir: "/workspace",
      },
    } as never);
  }

  it("refuses a sandbox-defaulted session with no runtime, and asks once", async () => {
    // The probe's own call, from an agent in exactly this state. Before the
    // fix it returned the command's output with isError=false.
    const tool = sandboxDefaultedWithoutRuntime();

    expect(await outcome(tool, "gate-degraded", { command: READ_ANOTHER_PROCESS })).toContain(
      PROCESS_INSPECTION_REFUSAL,
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toMatchObject({
      agentId: "agent-test-1",
      sessionKey: "agent:agent-test-1:probe-int1-b2",
    });
  });

  it("still runs that session's ordinary commands, so it is the gate refusing and not the host", async () => {
    // The control the reading needs: this session does run commands, so the
    // refusal above is the gate firing rather than the degraded host failing
    // on everything.
    const tool = sandboxDefaultedWithoutRuntime();

    const result = await outcome(tool, "gate-degraded-control", { command: HARMLESS });
    expect(result).not.toContain(PROCESS_INSPECTION_REFUSAL);
    expect(result).toContain("probe-int1-control");
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not gate a session that really is sandboxed", async () => {
    // The jail already denies it the node user's processes, so asking the
    // operator for a grant it could not use would be noise. Whatever the
    // container does with the command, no grant is asked for.
    const tool = trulySandboxed();

    expect(await outcome(tool, "gate-sandboxed", { command: READ_ANOTHER_PROCESS })).not.toContain(
      PROCESS_INSPECTION_REFUSAL,
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("gates a command that names the gateway host outright", async () => {
    // The other way into the same state, which did fire before this fix. It
    // must keep firing.
    const tool = sandboxDefaultedWithoutRuntime();

    expect(await outcome(tool, "gate-explicit", { command: READ_ANOTHER_PROCESS, host: "gateway" })).toContain(
      PROCESS_INSPECTION_REFUSAL,
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("runs the command once the agent holds the grant", async () => {
    dispose?.();
    const granting = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(granting);
    const tool = sandboxDefaultedWithoutRuntime();

    expect(await outcome(tool, "gate-granted", { command: READ_ANOTHER_PROCESS })).not.toContain(
      PROCESS_INSPECTION_REFUSAL,
    );
    expect(granting).toHaveBeenCalledTimes(1);
  });

  it("allows listing workspace and projects under the state folder without raising a capability request", async () => {
    const tool = sandboxDefaultedWithoutRuntime();
    const listCommand = `cd ${stateDir} && find workspace projects -type f -not -path '*/.git/*' 2>/dev/null | head -80`;

    const result = await outcome(tool, "gate-workspace-list", { command: listCommand });
    expect(result).not.toContain(PROCESS_INSPECTION_REFUSAL);
    expect(result).toContain("notes.md");
    expect(result).toContain("todo.md");
    expect(handler).not.toHaveBeenCalled();
  });

  it("still refuses a direct read of gateway diagnostics snapshots", async () => {
    const tool = sandboxDefaultedWithoutRuntime();
    const diagCommand = `cat ${stateDir}/diagnostics/heapsnapshots/heap-1.heapsnapshot`;

    expect(await outcome(tool, "gate-diagnostics-read", { command: diagCommand })).toContain(
      PROCESS_INSPECTION_REFUSAL,
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

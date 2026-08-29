import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  buildAgentRuntimeBaseEnv: vi.fn(),
  prepareAgentExecRuntime: vi.fn(),
  spawn: vi.fn(),
  issueCapability: vi.fn(),
  revokeCapability: vi.fn(),
}));

// The tool moved into the gateway and now imports these three modules
// directly; doubling the seams it used to import would be inert, and this
// suite would then spawn real processes and mint real gateway capabilities.
// Bare factories, as the seam doubles they replace were: pulling the real
// exec-runtime in would drag runtime-principals/provision.ts behind it, and
// that wants an execFile this suite deliberately blanks off node:child_process.
vi.mock("../../easyclaw/src/infra/agent-runtime-env.js", () => ({
  buildAgentRuntimeBaseEnv: runtimeMocks.buildAgentRuntimeBaseEnv,
}));

vi.mock("../../easyclaw/src/infra/exec-runtime.js", () => ({
  prepareAgentExecRuntime: runtimeMocks.prepareAgentExecRuntime,
}));

vi.mock("node:child_process", () => ({ spawn: runtimeMocks.spawn }));

vi.mock("../../easyclaw/src/gateway/local-runtime-capability.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  issueLocalRuntimeGatewayCapability: runtimeMocks.issueCapability,
  revokeLocalRuntimeGatewayCapability: runtimeMocks.revokeCapability,
}));

import { createCliMirrorTool } from "../../easyclaw/src/agents/tools/cli-mirror.js";

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  queueMicrotask(() => child.emit("close", 0));
  return child;
}

describe("cli_mirror runtime boundary", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "cli-mirror-safe-"));
    runtimeMocks.buildAgentRuntimeBaseEnv.mockReset().mockReturnValue({ PATH: "/usr/bin" });
    runtimeMocks.prepareAgentExecRuntime.mockReset().mockImplementation(async (input) => ({
      mode: "direct",
      identityStatus: "unsupported",
      identityReason: "test platform",
      command: input.command,
      execCommand: input.command,
      workdir: input.workdir,
      env: input.env,
      usePty: false,
      runtimeIdentity: undefined,
    }));
    runtimeMocks.spawn.mockReset().mockImplementation(fakeChild);
    runtimeMocks.issueCapability.mockReset().mockReturnValue({
      token: "elrc_test_runtime_token",
      capability: { capabilityId: "capability-1" },
    });
    runtimeMocks.revokeCapability.mockReset().mockReturnValue(true);
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("rejects direct fallback instead of running as the gateway user", async () => {
    const command = " printf '%s' hello; exit 0 ";
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await expect(tool.execute("call-1", { command, timeoutMs: 1_000 })).rejects.toThrow(
      /requires OS identity separation/u,
    );

    expect(runtimeMocks.buildAgentRuntimeBaseEnv).toHaveBeenCalledWith({
      sourceEnv: process.env,
      platform: process.platform,
    });
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "worker-a",
        command,
        workdir: workspace,
        workspaceRoot: workspace,
        env: { PATH: "/usr/bin" },
      }),
    );
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
    expect(runtimeMocks.issueCapability).not.toHaveBeenCalled();
  });

  it("gives an isolated CLI only a short-lived chat-completions capability", async () => {
    const command = "claw --model openai/proxy prompt test";
    runtimeMocks.prepareAgentExecRuntime.mockImplementationOnce(async (input) => {
      const principal = {
        uid: 22001,
        runtimeIdentity: "uid:22001",
      };
      const env = await input.augmentEnvironment({
        env: { PATH: "/usr/bin", OPENCLAW_GATEWAY_TOKEN: "must-not-pass" },
        runtimeIdentity: principal.runtimeIdentity,
        principal,
      });
      return {
        mode: "isolated",
        identityStatus: "isolated",
        command,
        execCommand: command,
        workdir: input.workdir,
        env,
        usePty: false,
        runtimeIdentity: principal.runtimeIdentity,
        principal,
        transportArgv: ["ssh", "runtime-command"],
      };
    });
    const tool = createCliMirrorTool({
      agentId: "worker-a",
      workspaceDir: workspace,
      sessionKey: "agent:worker-a:test",
      projectId: "project-a",
    });

    await tool.execute("call-secure", { command, timeoutMs: 1_000 });

    expect(runtimeMocks.issueCapability).toHaveBeenCalledWith({
      agentId: "worker-a",
      projectId: "project-a",
      sessionKey: "agent:worker-a:test",
      runtimeIdentity: "uid:22001",
      runtimeUid: 22001,
      ttlMs: 31_000,
      allowedHttpOperations: ["http.v1.chat.completions"],
    });
    expect(runtimeMocks.spawn).toHaveBeenCalledWith("ssh", ["runtime-command"], {
      cwd: workspace,
      env: {
        PATH: "/usr/bin",
        OPENAI_BASE_URL: "http://127.0.0.1:18789/v1",
        OPENAI_API_KEY: "elrc_test_runtime_token",
      },
      // stdin is IGNORED, not inherited: the isolated CLI must not be able to
      // read whatever the parent had on stdin. Asserted rather than relaxed to
      // objectContaining, so loosening it back to "inherit" fails here.
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(runtimeMocks.revokeCapability).toHaveBeenCalledWith("capability-1");
  });

  it("rejects a working directory outside the current workspace", async () => {
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await expect(
      tool.execute("call-2", { command: "true", cwd: path.dirname(workspace) }),
    ).rejects.toThrow(/inside the current workspace/i);
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });
});

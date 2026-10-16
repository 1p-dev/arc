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
  resolveSessionProjectWorkspace: vi.fn(),
}));

// The tool moved into the runtime and now imports these three modules
// directly; doubling the seams it used to import would be inert, and this
// suite would then spawn real processes and mint real runtime capabilities.
// The exec runtime is doubled too, so the identity it reports is the test's
// and not this machine's.
vi.mock("../../runtime/src/infra/agent-runtime-env.js", () => ({
  buildAgentRuntimeBaseEnv: runtimeMocks.buildAgentRuntimeBaseEnv,
}));

vi.mock("../../runtime/src/infra/exec-runtime.js", () => ({
  prepareAgentExecRuntime: runtimeMocks.prepareAgentExecRuntime,
}));

vi.mock("node:child_process", () => ({ spawn: runtimeMocks.spawn }));

vi.mock("../../runtime/src/gateway/local-runtime-capability.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  issueLocalRuntimeGatewayCapability: runtimeMocks.issueCapability,
  revokeLocalRuntimeGatewayCapability: runtimeMocks.revokeCapability,
}));

// The session's project workspace comes from the orchestration database; the
// double answers it per test, and with no project for the suites that predate it.
vi.mock("../../runtime/src/agents/session-project-workspace.js", () => ({
  resolveSessionProjectWorkspace: runtimeMocks.resolveSessionProjectWorkspace,
}));

import { createCliMirrorTool } from "../../runtime/src/agents/tools/cli-mirror.js";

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
    // The real runtime's refusal, verbatim: a capability cannot be bound where
    // the gateway has no identity.
    runtimeMocks.prepareAgentExecRuntime.mockReset().mockImplementation(async (input) => {
      if (input.augmentEnvironment) {
        throw new Error(
          "Agent command execution needs the gateway's runtime identity, and the gateway has no runtime identity on win32; a Vault-backed or capability-bearing command cannot run here",
        );
      }
      return {
        command: input.command,
        argv: ["/bin/bash", "-lc", input.command],
        workdir: input.workdir,
        env: input.env,
        usePty: false,
        runtimeIdentity: undefined,
        runtimeUid: undefined,
      };
    });
    runtimeMocks.spawn.mockReset().mockImplementation(fakeChild);
    runtimeMocks.issueCapability.mockReset().mockReturnValue({
      token: "elrc_test_runtime_token",
      capability: { capabilityId: "capability-1" },
    });
    runtimeMocks.revokeCapability.mockReset().mockReturnValue(true);
    runtimeMocks.resolveSessionProjectWorkspace.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("refuses to run where the gateway has no identity to bind the capability to", async () => {
    const command = " printf '%s' hello; exit 0 ";
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await expect(tool.execute("call-1", { command, timeoutMs: 1_000 })).rejects.toThrow(
      /needs the gateway's runtime identity/u,
    );

    expect(runtimeMocks.buildAgentRuntimeBaseEnv).toHaveBeenCalledWith({
      sourceEnv: process.env,
      platform: process.platform,
    });
    expect(runtimeMocks.prepareAgentExecRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        workdir: workspace,
        env: { PATH: "/usr/bin" },
      }),
    );
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
    expect(runtimeMocks.issueCapability).not.toHaveBeenCalled();
  });

  it("gives the CLI only a short-lived chat-completions capability, bound to the gateway's uid", async () => {
    const command = "mycli --model openai/proxy prompt test";
    runtimeMocks.prepareAgentExecRuntime.mockImplementationOnce(async (input) => {
      const env = await input.augmentEnvironment({
        env: { PATH: "/usr/bin", PLAYER_ONE_GATEWAY_TOKEN: "must-not-pass" },
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
      });
      return {
        command,
        argv: ["/bin/bash", "-lc", command],
        workdir: input.workdir,
        env,
        usePty: false,
        runtimeIdentity: "uid:1000",
        runtimeUid: 1000,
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
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
      ttlMs: 31_000,
      allowedHttpOperations: ["http.v1.chat.completions"],
    });
    // Spawned as the gateway user: the shell leads argv, the command is one argument.
    expect(runtimeMocks.spawn).toHaveBeenCalledWith("/bin/bash", ["-lc", command], {
      cwd: workspace,
      env: {
        PATH: "/usr/bin",
        OPENAI_BASE_URL: "http://127.0.0.1:18789/v1",
        OPENAI_API_KEY: "elrc_test_runtime_token",
      },
      // stdin is IGNORED, not inherited: the CLI must not be able to read
      // whatever the parent had on stdin. Asserted rather than relaxed to
      // objectContaining, so loosening it back to "inherit" fails here.
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(runtimeMocks.revokeCapability).toHaveBeenCalledWith("capability-1");
  });

  // #765: Node reports a missing cwd as `spawn /bin/bash ENOENT`, naming the
  // shell although the shell is installed. The tool now names the directory
  // and prepares nothing: no runtime, no capability, no spawn.
  it("names a missing working directory instead of spawning into it", async () => {
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await expect(tool.execute("call-missing-cwd", { command: "printf ok", cwd: "build/out" })).rejects.toThrow(
      'cli_mirror: the working directory "build/out" does not exist in this workspace, so nothing was run.',
    );
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
    expect(runtimeMocks.issueCapability).not.toHaveBeenCalled();
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });

  it("names a workspace root that is missing on disk", async () => {
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: path.join(workspace, "gone") });

    await expect(tool.execute("call-missing-root", { command: "printf ok" })).rejects.toThrow(
      "cli_mirror: this agent's workspace directory does not exist on disk, so nothing was run.",
    );
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });

  it("refuses a cwd that is a file rather than a directory", async () => {
    fs.writeFileSync(path.join(workspace, "notes.txt"), "x");
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await expect(tool.execute("call-file-cwd", { command: "printf ok", cwd: "notes.txt" })).rejects.toThrow(
      /"notes\.txt" does not exist in this workspace/u,
    );
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });

  it("control: an existing subdirectory is spawned into", async () => {
    fs.mkdirSync(path.join(workspace, "build"));
    runtimeMocks.prepareAgentExecRuntime.mockImplementationOnce(async (input) => ({
      command: input.command,
      argv: ["/bin/bash", "-lc", input.command],
      workdir: input.workdir,
      env: await input.augmentEnvironment({ env: {}, runtimeIdentity: "uid:1000", runtimeUid: 1000 }),
      usePty: false,
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    }));
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await tool.execute("call-existing-cwd", { command: "printf ok", cwd: "build" });

    expect(runtimeMocks.spawn).toHaveBeenCalledWith(
      "/bin/bash",
      ["-lc", "printf ok"],
      expect.objectContaining({ cwd: path.join(workspace, "build") }),
    );
  });

  it("rejects a working directory outside the current workspace", async () => {
    const tool = createCliMirrorTool({ agentId: "worker-a", workspaceDir: workspace });

    await expect(tool.execute("call-2", { command: "true", cwd: path.dirname(workspace) })).rejects.toThrow(
      /inside the current workspace/i,
    );
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });
});

/** A runtime that spawns as a fixed uid, so a call reaches spawn and its cwd can be read off it. */
function spawningRuntime() {
  return async (input: {
    command: string;
    workdir: string;
    augmentEnvironment: (args: Record<string, unknown>) => Promise<Record<string, string>>;
  }) => ({
    command: input.command,
    argv: ["/bin/bash", "-lc", input.command],
    workdir: input.workdir,
    env: await input.augmentEnvironment({ env: {}, runtimeIdentity: "uid:1000", runtimeUid: 1000 }),
    usePty: false,
    runtimeIdentity: "uid:1000",
    runtimeUid: 1000,
  });
}

function spawnedCwd(): string | undefined {
  return (runtimeMocks.spawn.mock.calls[0]?.[2] as { cwd?: string } | undefined)?.cwd;
}

// 2026-10-16 shakedown on mai: in a chat bound to the Testing project, cli_mirror
// resolved cwd against the agent's own workspace only. The project-relative
// directory "did not exist in this workspace", and the project directory's
// absolute path was refused as outside it, while workspace_write_file in the
// same chat wrote into the project. The root is now the one the file tools use.
describe("cli_mirror in a chat bound to a project", () => {
  const sessionKey = "agent:main:project-chat";
  let scratch: string;
  let agentWorkspace: string;
  let projectWorkspace: string;
  let outside: string;

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cli-mirror-project-"));
    agentWorkspace = path.join(scratch, "workspaces", "main");
    projectWorkspace = path.join(scratch, "workspaces", "projects", "testing");
    outside = path.join(scratch, "outside");
    for (const dir of [agentWorkspace, path.join(projectWorkspace, "app"), outside]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    runtimeMocks.buildAgentRuntimeBaseEnv.mockReset().mockReturnValue({ PATH: "/usr/bin" });
    runtimeMocks.prepareAgentExecRuntime.mockReset().mockImplementation(spawningRuntime());
    runtimeMocks.spawn.mockReset().mockImplementation(fakeChild);
    runtimeMocks.issueCapability.mockReset().mockReturnValue({
      token: "elrc_test_runtime_token", // secret-scan-ok: synthetic fixture
      capability: { capabilityId: "capability-1" },
    });
    runtimeMocks.revokeCapability.mockReset().mockReturnValue(true);
    runtimeMocks.resolveSessionProjectWorkspace
      .mockReset()
      .mockImplementation((key: string | undefined) =>
        key === sessionKey
          ? { workspaceDir: projectWorkspace, workspaceId: "ws-testing", workspaceName: "Testing" }
          : null,
      );
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function projectTool() {
    return createCliMirrorTool({ agentId: "main", workspaceDir: agentWorkspace, sessionKey });
  }

  it("runs a project-relative cwd inside the project workspace", async () => {
    await projectTool().execute("call-relative", { command: "mycli --help", cwd: "app" });

    expect(runtimeMocks.resolveSessionProjectWorkspace).toHaveBeenCalledWith(sessionKey);
    expect(spawnedCwd()).toBe(path.join(projectWorkspace, "app"));
  });

  it("accepts the project directory's absolute path", async () => {
    await projectTool().execute("call-absolute", { command: "mycli --help", cwd: path.join(projectWorkspace, "app") });

    expect(spawnedCwd()).toBe(path.join(projectWorkspace, "app"));
  });

  it("defaults to the project workspace's root, not the agent's", async () => {
    await projectTool().execute("call-default", { command: "pwd" });

    expect(spawnedCwd()).toBe(projectWorkspace);
  });

  it("names the project workspace when a project-relative cwd is missing", async () => {
    await expect(projectTool().execute("call-missing", { command: "pwd", cwd: "nope" })).rejects.toThrow(
      'cli_mirror: the working directory "nope" does not exist in this chat\'s project workspace "Testing", so nothing was run.',
    );
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });

  it("still refuses a cwd that climbs out of the project workspace", async () => {
    for (const cwd of ["..", "../..", "app/../../..", "../main"]) {
      runtimeMocks.spawn.mockClear();
      await expect(projectTool().execute(`call-escape-${cwd}`, { command: "pwd", cwd })).rejects.toThrow(
        /must stay inside the current workspace, which for this chat is its project workspace "Testing"/u,
      );
      expect(runtimeMocks.spawn, cwd).not.toHaveBeenCalled();
    }
    expect(runtimeMocks.prepareAgentExecRuntime).not.toHaveBeenCalled();
    expect(runtimeMocks.issueCapability).not.toHaveBeenCalled();
  });

  it("refuses absolute paths outside the project workspace, the agent's own workspace among them", async () => {
    for (const cwd of [outside, agentWorkspace, "/", path.dirname(projectWorkspace)]) {
      await expect(projectTool().execute("call-abs-escape", { command: "pwd", cwd })).rejects.toThrow(
        /must stay inside the current workspace/u,
      );
    }
    expect(runtimeMocks.spawn).not.toHaveBeenCalled();
  });

  it("tails a file in the project workspace, and nothing outside it, a symlink out included", async () => {
    fs.writeFileSync(path.join(projectWorkspace, "app", "build.log"), "project-log-line\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside-secret\n");
    fs.writeFileSync(path.join(agentWorkspace, "private.txt"), "agent-private\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(projectWorkspace, "app", "leak.log"));

    const inside = await projectTool().execute("call-tail", { tailFile: "build.log", cwd: "app", timeoutMs: 400 });
    expect(inside.content[0]?.text).toContain("project-log-line");

    for (const tailFile of [
      "../../../outside/secret.txt",
      path.join(outside, "secret.txt"),
      path.join(agentWorkspace, "private.txt"),
      "app/leak.log",
      "app/*.log",
    ]) {
      const result = await projectTool().execute("call-tail-escape", { tailFile, timeoutMs: 400 });
      const text = result.content[0]?.text ?? "";
      expect(text, tailFile).not.toContain("outside-secret");
      expect(text, tailFile).not.toContain("agent-private");
    }
  });

  it("keeps the agent's own workspace for a chat with no project", async () => {
    const tool = createCliMirrorTool({ agentId: "main", workspaceDir: agentWorkspace, sessionKey: "agent:main:main" });

    await tool.execute("call-no-project", { command: "pwd" });
    expect(spawnedCwd()).toBe(agentWorkspace);

    await expect(tool.execute("call-no-project-escape", { command: "pwd", cwd: projectWorkspace })).rejects.toThrow(
      "cli_mirror: cwd and tail paths must stay inside the current workspace.",
    );
  });
});

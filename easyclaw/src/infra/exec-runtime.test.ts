import { describe, expect, it, vi } from "vitest";
import type { RuntimePrincipalResolution } from "../runtime-principals/provision.js";
import { prepareAgentExecRuntime, requireSecureRuntimeIdentity } from "./exec-runtime.js";

const isolatedPrincipal: RuntimePrincipalResolution = {
  status: "isolated",
  principal: {
    agentId: "worker-a",
    principalKey: "a".repeat(64),
    username: "ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
    uid: 22001,
    gid: 22001,
    homeDir: "/home/ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
    shell: "/bin/bash",
    identityFile: "/state/runtime-principals/keys/ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
    runtimeIdentity: "uid:22001",
  },
};

function baseParams() {
  return {
    agentId: "worker-a",
    command: "printf '%s\\n' hello",
    workdir: "/workspace/worker-a",
    workspaceRoot: "/workspace/worker-a",
    env: {
      PATH: "/usr/bin",
      HOME: "/home/gateway",
      USER: "gateway",
      LOGNAME: "gateway",
      LANG: "C.UTF-8",
      OPENCLAW_SHELL: "exec",
    },
    usePty: false,
    shell: { command: "/bin/bash", args: ["-c"] },
    platform: "linux" as NodeJS.Platform,
  };
}

describe("agent exec runtime", () => {
  it("uses the isolated principal and preserves the command, shell, cwd, and environment", async () => {
    const resolvePrincipal = vi.fn(async () => isolatedPrincipal);
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      resolvePrincipal,
    });

    expect(result.mode).toBe("isolated");
    expect(result.command).toBe("printf '%s\\n' hello");
    expect(result.runtimeIdentity).toBe("uid:22001");
    expect(result.transportArgv).toEqual(
      expect.arrayContaining([
        "ssh",
        "-T",
        "-i",
        isolatedPrincipal.status === "isolated"
          ? isolatedPrincipal.principal.identityFile
          : "unreachable",
        "ocr-aaaaaaaaaaaaaaaaaaaaaaaa@127.0.0.1",
      ]),
    );
    expect(result.transportArgv?.at(-1)).toContain("/bin/bash");
    expect(result.transportArgv?.at(-1)).toContain("/workspace/worker-a");
    expect(result.transportArgv?.at(-1)).toContain("/usr/bin/env -i --");
    expect(result.transportArgv?.at(-1)).toContain("printf");
    expect(result.transportArgv).toContain("LogLevel=ERROR");
    expect(result.transportArgv).toContain("ConnectTimeout=5");
    expect(result.transportArgv).toContain("ConnectionAttempts=1");
    expect(result.env).toMatchObject({
      HOME: "/home/ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
      USER: "ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
      LOGNAME: "ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
      SHELL: "/bin/bash",
    });
    expect(result.transportEnv).toMatchObject({
      HOME: "/home/gateway",
      USER: "gateway",
      LOGNAME: "gateway",
    });
    expect(requireSecureRuntimeIdentity(result)).toBe("uid:22001");
  });

  it("requests a remote PTY without changing the command", async () => {
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      command: "bash -il",
      usePty: true,
      resolvePrincipal: async () => isolatedPrincipal,
    });

    expect(result.mode).toBe("isolated");
    expect(result.command).toBe("bash -il");
    expect(result.transportArgv).toContain("-tt");
    expect(result.transportArgv).not.toContain("-T");
  });

  it("keeps remote capabilities out of the local SSH transport environment", async () => {
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      resolvePrincipal: async () => isolatedPrincipal,
      augmentEnvironment: async ({ env }) => ({
        ...env,
        EASY_RUNTIME_GATEWAY_CAPABILITY: "opaque-capability",
      }),
    });

    expect(result.env.EASY_RUNTIME_GATEWAY_CAPABILITY).toBe("opaque-capability");
    expect(result.transportEnv.EASY_RUNTIME_GATEWAY_CAPABILITY).toBeUndefined();
    expect(result.transportArgv?.at(-1)).toContain("opaque-capability");
  });

  it("exposes an approved per-agent cache only after the helper grants it", async () => {
    const resolvePrincipal = vi.fn(async () => ({
      ...isolatedPrincipal,
      principal: {
        ...isolatedPrincipal.principal,
        agentCacheReady: true,
      },
    }));
    const agentCache = {
      rootDir: "/tmp/easy/agent-cache",
      agentKey: "b".repeat(64),
      agentDir: `/tmp/easy/agent-cache/${"b".repeat(64)}`,
    };
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      agentCache,
      resolvePrincipal,
    });

    expect(resolvePrincipal).toHaveBeenCalledWith(
      expect.objectContaining({
        agentCacheRoot: agentCache.rootDir,
        agentCacheKey: agentCache.agentKey,
      }),
    );
    expect(result.env.EASY_AGENT_CACHE_DIR).toBe(agentCache.agentDir);
    expect(result.transportEnv.EASY_AGENT_CACHE_DIR).toBeUndefined();
  });

  it("keeps isolation available when optional cache provisioning fails", async () => {
    const agentCache = {
      rootDir: "/tmp/easy/agent-cache",
      agentKey: "b".repeat(64),
      agentDir: `/tmp/easy/agent-cache/${"b".repeat(64)}`,
    };
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      agentCache,
      resolvePrincipal: async () => ({
        ...isolatedPrincipal,
        principal: {
          ...isolatedPrincipal.principal,
          agentCacheReady: false,
        },
      }),
    });

    expect(result.mode).toBe("isolated");
    expect(result.env.EASY_AGENT_CACHE_DIR).toBeUndefined();
  });

  it("passes ordinary sh commands as one unchanged shell argument", async () => {
    const command = 'printf "%s" "$HOME"; exit 7';
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      command,
      shell: { command: "/bin/sh", args: ["-c"] },
      resolvePrincipal: async () => isolatedPrincipal,
    });

    expect(result.mode).toBe("isolated");
    expect(result.command).toBe(command);
    expect(result.transportArgv?.at(-1)).toContain("'/bin/sh' '-c'");
    expect(result.transportArgv?.at(-1)).toContain(`'${command}'`);
  });

  it("keeps non-secret Linux commands direct when identity separation is unavailable", async () => {
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      resolvePrincipal: async () => ({
        status: "unavailable",
        reason: "runtime helper is missing",
      }),
    });

    expect(result).toMatchObject({
      mode: "direct",
      identityStatus: "unavailable",
      identityReason: "runtime helper is missing",
      runtimeIdentity: undefined,
    });
    expect(() => requireSecureRuntimeIdentity(result)).toThrow(/secure vault use is denied/i);
  });

  it("does not claim a Linux identity when principal resolution throws", async () => {
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      resolvePrincipal: async () => {
        throw new Error("helper crashed");
      },
    });

    expect(result).toMatchObject({
      mode: "direct",
      identityStatus: "unavailable",
      identityReason: "runtime principal resolution failed",
      runtimeIdentity: undefined,
    });
    expect(() => requireSecureRuntimeIdentity(result)).toThrow(/secure vault use is denied/i);
  });

  it("does not provision or claim an identity without a trusted Linux workspace", async () => {
    const resolvePrincipal = vi.fn();

    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      workspaceRoot: undefined,
      resolvePrincipal,
    });

    expect(result).toMatchObject({
      mode: "direct",
      identityStatus: "unavailable",
      runtimeIdentity: undefined,
    });
    expect(resolvePrincipal).not.toHaveBeenCalled();
    expect(() => requireSecureRuntimeIdentity(result)).toThrow(/secure vault use is denied/i);
  });

  it("fails closed for secure use on Windows without invoking a Linux provisioner", async () => {
    const resolvePrincipal = vi.fn();
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      platform: "win32",
      workspaceRoot: undefined,
      resolvePrincipal,
    });

    expect(result.mode).toBe("direct");
    expect(result.identityStatus).toBe("unsupported");
    expect(resolvePrincipal).not.toHaveBeenCalled();
    expect(() => requireSecureRuntimeIdentity(result)).toThrow(/secure vault use is denied/i);
  });
});

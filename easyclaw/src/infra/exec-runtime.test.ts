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

  it("threads an allowlisted canonical CLI credential into principal provisioning", async () => {
    const resolvePrincipal = vi.fn(async () => isolatedPrincipal);
    await prepareAgentExecRuntime({
      ...baseParams(),
      canonicalCliCredential: "codex",
      canonicalCliCredentialSource:
        "/state/runtime-credential-staging/cli-example/.codex/auth.json",
      canonicalCliCredentialScope: "session-0123456789abcdefabcd",
      resolvePrincipal,
    });

    expect(resolvePrincipal).toHaveBeenCalledWith(
      expect.objectContaining({
        canonicalCliCredential: "codex",
        canonicalCliCredentialSource:
          "/state/runtime-credential-staging/cli-example/.codex/auth.json",
        canonicalCliCredentialScope: "session-0123456789abcdefabcd",
      }),
    );
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      canonicalCliCredential: "codex",
      canonicalCliCredentialScope: "session-0123456789abcdefabcd",
      resolvePrincipal,
    });
    expect(result.env.CODEX_HOME).toBe(
      "/home/ocr-aaaaaaaaaaaaaaaaaaaaaaaa/.codex-sessions/session-0123456789abcdefabcd",
    );
  });

  it("keeps concurrent preparations independent: each spawn pins its own principal HOME", async () => {
    // Regression shape for the live "codex saw the gateway HOME" report: two
    // harness spawns prepared CONCURRENTLY (claude + codex) must each end up
    // with their own principal identity, with no cross-talk through shared
    // objects and no mutation of the caller's env (a shared base env leaking
    // one spawn's pins into the other would reproduce the report).
    const principalB: RuntimePrincipalResolution = {
      status: "isolated",
      principal: {
        agentId: "worker-b",
        principalKey: "b".repeat(64),
        username: "ocr-bbbbbbbbbbbbbbbbbbbbbbbb",
        uid: 22002,
        gid: 22002,
        homeDir: "/home/ocr-bbbbbbbbbbbbbbbbbbbbbbbb",
        shell: "/bin/bash",
        identityFile: "/state/runtime-principals/keys/ocr-bbbbbbbbbbbbbbbbbbbbbbbb",
        runtimeIdentity: "uid:22002",
      },
    };
    const sharedEnv = baseParams().env;
    const originalSharedEnv = { ...sharedEnv };

    // Interleave the resolutions: A starts first but finishes LAST, so B's
    // preparation completes in the middle of A's. Shared mutable state in the
    // assembly path would let the late finisher observe the other's pins.
    let releaseA: (value: RuntimePrincipalResolution) => void = () => {};
    const resolveA = vi.fn(
      () => new Promise<RuntimePrincipalResolution>((resolve) => { releaseA = resolve; }),
    );
    const resolveB = vi.fn(async () => principalB);

    const prepareA = prepareAgentExecRuntime({
      ...baseParams(),
      env: sharedEnv,
      canonicalCliCredential: "codex" as const,
      canonicalCliCredentialScope: "session-aaaaaaaaaaaaaaaaaaaa",
      resolvePrincipal: resolveA,
    });
    const resultB = await prepareAgentExecRuntime({
      ...baseParams(),
      agentId: "worker-b",
      env: sharedEnv,
      resolvePrincipal: resolveB,
    });
    releaseA(isolatedPrincipal);
    const resultA = await prepareA;

    expect(resultA.env).toMatchObject({
      HOME: "/home/ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
      USER: "ocr-aaaaaaaaaaaaaaaaaaaaaaaa",
      CODEX_HOME:
        "/home/ocr-aaaaaaaaaaaaaaaaaaaaaaaa/.codex-sessions/session-aaaaaaaaaaaaaaaaaaaa",
    });
    expect(resultB.env).toMatchObject({
      HOME: "/home/ocr-bbbbbbbbbbbbbbbbbbbbbbbb",
      USER: "ocr-bbbbbbbbbbbbbbbbbbbbbbbb",
    });
    // The codex-only CODEX_HOME projection must not bleed into the other spawn.
    expect(resultB.env.CODEX_HOME).toBeUndefined();
    // The caller's shared env object stays untouched -- assembly is pure.
    expect(sharedEnv).toEqual(originalSharedEnv);
    // Neither result aliases the shared input object.
    expect(resultA.env).not.toBe(sharedEnv);
    expect(resultB.env).not.toBe(sharedEnv);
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

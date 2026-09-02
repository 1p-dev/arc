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

/**
 * Stand in for the on-disk environment carrier (#327).
 *
 * The real writer needs a managed temp root and a provisioned principal to grant
 * access to, neither of which exists in a unit run. `written` captures what
 * WOULD have gone to disk, which is where the values are asserted now that argv
 * no longer carries them.
 */
function stubEnvFile() {
  const written: Record<string, string>[] = [];
  const writeEnvFile = async (input: { env: Record<string, string>; username: string }) => {
    written.push({ ...input.env });
    return {
      path: `/managed/exec-env-${written.length}/env.sh`,
      directory: `/managed/exec-env-${written.length}`,
      cleanup: async () => {},
    };
  };
  return { writeEnvFile, written };
}

function baseParams() {
  return {
    writeEnvFile: stubEnvFile().writeEnvFile,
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
    const envFile = stubEnvFile();
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      writeEnvFile: envFile.writeEnvFile,
      resolvePrincipal: async () => isolatedPrincipal,
      augmentEnvironment: async ({ env }) => ({
        ...env,
        EASY_RUNTIME_GATEWAY_CAPABILITY: "opaque-capability",
      }),
    });

    expect(result.env.EASY_RUNTIME_GATEWAY_CAPABILITY).toBe("opaque-capability");
    expect(result.transportEnv.EASY_RUNTIME_GATEWAY_CAPABILITY).toBeUndefined();
    // #327: the capability reaches the remote through the env file, never argv.
    expect(envFile.written.at(-1)?.EASY_RUNTIME_GATEWAY_CAPABILITY).toBe("opaque-capability");
    expect(result.transportArgv?.at(-1)).not.toContain("opaque-capability");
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

  // Issue #327. `buildRemoteCommand` used to render every assignment as a
  // positional argument to `env -i`, so the transport's world-readable
  // /proc/<pid>/cmdline carried platform credentials for the command's whole
  // lifetime. Any local process -- including an agent running `ps aux` for an
  // ordinary reason -- could read them straight out of it.
  describe("#327 environment never reaches argv", () => {
    it("keeps credential values out of the transport argv and puts them in the env file", async () => {
      const envFile = stubEnvFile();
      const result = await prepareAgentExecRuntime({
        ...baseParams(),
        writeEnvFile: envFile.writeEnvFile,
        env: {
          PATH: "/usr/bin",
          ADMIN_API_KEY: "admin-secret-value",
          FOLD_TOKEN: "fold-secret-value",
          DROPBOX_CLIENT_SECRET: "dropbox-secret-value",
        },
        resolvePrincipal: async () => isolatedPrincipal,
      });

      const argv = (result.transportArgv ?? []).join(" ");
      for (const value of ["admin-secret-value", "fold-secret-value", "dropbox-secret-value"]) {
        expect(argv).not.toContain(value);
      }
      // Names are not secret and stay useful for diagnosis; only values moved.
      expect(envFile.written.at(-1)).toMatchObject({
        ADMIN_API_KEY: "admin-secret-value",
        FOLD_TOKEN: "fold-secret-value",
        DROPBOX_CLIENT_SECRET: "dropbox-secret-value",
      });
      expect(result.mode).toBe("isolated");
      if (result.mode !== "isolated") return;
      expect(argv).toContain(result.envFile.path);
    });

    it("still clears the inherited environment and sources the staged file", async () => {
      const result = await prepareAgentExecRuntime({
        ...baseParams(),
        resolvePrincipal: async () => isolatedPrincipal,
      });

      const remote = result.transportArgv?.at(-1) ?? "";
      // `env -i` must survive the change, or the command silently inherits the
      // login shell's environment instead of exactly the projected set.
      expect(remote).toContain("/usr/bin/env -i --");
      expect(remote).toContain('. "$1"');
      expect(remote).toContain('rm -f "$1"');
      expect(remote).toContain('exec "$@"');
    });

    it("refuses the launch when the environment cannot be staged", async () => {
      const result = await prepareAgentExecRuntime({
        ...baseParams(),
        writeEnvFile: async () => {
          throw new Error("setfacl missing");
        },
        resolvePrincipal: async () => isolatedPrincipal,
      });

      // Never a silent downgrade: callers throw on Linux for a direct result, so
      // a staging failure surfaces instead of running without the boundary.
      expect(result).toMatchObject({ mode: "direct", identityStatus: "unavailable" });
      expect(result.mode === "direct" && result.identityReason).toMatch(/setfacl missing/);
    });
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

  // Regression: the principal is granted the WORKSPACE, but the remote command
  // cds into `workdir`. A workdir outside that workspace -- a managed temp dir,
  // which is what oc_acp_test defaults to -- was never granted, so every run
  // there died on its first line with "cd: /tmp/easy/managed/...: Permission
  // denied" and every harness looked broken however healthy it was.
  describe("workdir outside the workspace", () => {
    it("grants the principal access to a managed temp workdir", async () => {
      const grantWorkdirAccess = vi.fn(async () => {});
      await prepareAgentExecRuntime({
        ...baseParams(),
        workdir: "/tmp/easy/managed/acp-test-Ip1hhB",
        workspaceRoot: "/workspace/worker-a",
        resolvePrincipal: async () => isolatedPrincipal,
        grantWorkdirAccess,
      });

      expect(grantWorkdirAccess).toHaveBeenCalledTimes(1);
      expect(grantWorkdirAccess).toHaveBeenCalledWith({
        directory: "/tmp/easy/managed/acp-test-Ip1hhB",
        username: isolatedPrincipal.principal.username,
        // rwx, not r-X: the harness writes into its own working directory.
        directoryPermissions: "rwx",
      });
    });

    it("does not re-grant a workdir already inside the workspace", async () => {
      const grantWorkdirAccess = vi.fn(async () => {});
      await prepareAgentExecRuntime({
        ...baseParams(),
        workdir: "/workspace/worker-a/sub/dir",
        workspaceRoot: "/workspace/worker-a",
        resolvePrincipal: async () => isolatedPrincipal,
        grantWorkdirAccess,
      });

      // The workspace grant already covers it, and setfacl -R over a real
      // workspace on every exec would be expensive.
      expect(grantWorkdirAccess).not.toHaveBeenCalled();
    });

    it("treats the workspace root itself as inside", async () => {
      const grantWorkdirAccess = vi.fn(async () => {});
      await prepareAgentExecRuntime({
        ...baseParams(),
        workdir: "/workspace/worker-a",
        workspaceRoot: "/workspace/worker-a",
        resolvePrincipal: async () => isolatedPrincipal,
        grantWorkdirAccess,
      });

      expect(grantWorkdirAccess).not.toHaveBeenCalled();
    });

    it("does not mistake a sibling with a shared prefix for a child", async () => {
      const grantWorkdirAccess = vi.fn(async () => {});
      await prepareAgentExecRuntime({
        ...baseParams(),
        workdir: "/workspace/worker-a-other",
        workspaceRoot: "/workspace/worker-a",
        resolvePrincipal: async () => isolatedPrincipal,
        grantWorkdirAccess,
      });

      expect(grantWorkdirAccess).toHaveBeenCalledTimes(1);
    });

    it("still prepares an isolated runtime when the grant fails", async () => {
      // A host without setfacl must still get its identity boundary: the run
      // then hits the same EACCES it would have anyway, which is a far better
      // trade than dropping to a direct, unisolated run over a missed ACL.
      const result = await prepareAgentExecRuntime({
        ...baseParams(),
        workdir: "/tmp/easy/managed/acp-test-nogrant",
        workspaceRoot: "/workspace/worker-a",
        resolvePrincipal: async () => isolatedPrincipal,
        grantWorkdirAccess: async () => {
          throw new Error("setfacl: command not found");
        },
      });

      expect(result.mode).toBe("isolated");
      expect(result.identityStatus).toBe("isolated");
    });
  });
});

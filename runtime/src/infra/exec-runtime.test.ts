import { describe, expect, it, vi } from "vitest";
import {
  describeMissingRuntimeIdentity,
  prepareAgentExecRuntime,
  renderExecArgv,
  requireGatewayRuntimeIdentity,
  resolveGatewayRuntimeIdentity,
} from "./exec-runtime.js";

function baseParams() {
  return {
    command: "printf '%s\\n' hello",
    workdir: "/workspace/worker-a",
    env: {
      PATH: "/usr/bin",
      HOME: "/home/node",
      USER: "node",
      LOGNAME: "node",
      LANG: "C.UTF-8",
      PLAYER_ONE_SHELL: "exec",
    },
    usePty: false,
    shell: { command: "/bin/bash", args: ["-c"] },
    platform: "linux" as NodeJS.Platform,
    getuid: () => 1000,
  };
}

describe("agent exec runtime", () => {
  it("spawns the command as the gateway user, one unchanged argument to the shell", async () => {
    const result = await prepareAgentExecRuntime(baseParams());

    expect(result.command).toBe("printf '%s\\n' hello");
    expect(result.argv).toEqual(["/bin/bash", "-c", "printf '%s\\n' hello"]);
    expect(result.workdir).toBe("/workspace/worker-a");
    expect(result.usePty).toBe(false);
    // The environment is the caller's own: no second HOME, no second USER.
    expect(result.env).toEqual(baseParams().env);
    expect(result.runtimeIdentity).toBe("uid:1000");
    expect(result.runtimeUid).toBe(1000);
  });

  it("keeps a launcher in front of the shell and the command last", async () => {
    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      command: 'curl -H "Authorization: Bearer $TOKEN" https://example.test',
      shell: { command: "/usr/local/bin/player-one-vault", args: ["use", "--", "/bin/bash", "-c"] },
    });

    expect(result.argv).toEqual([
      "/usr/local/bin/player-one-vault",
      "use",
      "--",
      "/bin/bash",
      "-c",
      'curl -H "Authorization: Bearer $TOKEN" https://example.test',
    ]);
    expect(renderExecArgv(result.argv)).toBe(
      `exec '/usr/local/bin/player-one-vault' 'use' '--' '/bin/bash' '-c' 'curl -H "Authorization: Bearer $TOKEN" https://example.test'`,
    );
  });

  it("passes the PTY request through unchanged", async () => {
    const result = await prepareAgentExecRuntime({ ...baseParams(), command: "bash -il", usePty: true });

    expect(result.command).toBe("bash -il");
    expect(result.usePty).toBe(true);
  });

  it("hands augmentEnvironment the gateway's identity and returns what it adds", async () => {
    const augmentEnvironment = vi.fn(async ({ env, runtimeIdentity, runtimeUid }) => ({
      ...env,
      PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY: `opaque-capability-for-${runtimeIdentity}-${runtimeUid}`,
    }));

    const result = await prepareAgentExecRuntime({ ...baseParams(), augmentEnvironment });

    expect(augmentEnvironment).toHaveBeenCalledWith({
      env: baseParams().env,
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    });
    expect(result.env.PLAYER_ONE_RUNTIME_GATEWAY_CAPABILITY).toBe("opaque-capability-for-uid:1000-1000");
    // The capability rides in the environment only, never in argv.
    expect(result.argv.join(" ")).not.toContain("opaque-capability");
  });

  it("does not alias or mutate the caller's environment", async () => {
    const env = baseParams().env;
    const before = { ...env };

    const result = await prepareAgentExecRuntime({
      ...baseParams(),
      env,
      augmentEnvironment: async (input) => ({ ...input.env, ADDED: "1" }),
    });

    expect(result.env).not.toBe(env);
    expect(env).toEqual(before);
    expect(result.env.ADDED).toBe("1");
  });

  it("has no identity off Linux and runs a plain command there anyway", async () => {
    const result = await prepareAgentExecRuntime({ ...baseParams(), platform: "darwin" });

    expect(result.runtimeIdentity).toBeUndefined();
    expect(result.runtimeUid).toBeUndefined();
    expect(result.argv).toEqual(["/bin/bash", "-c", "printf '%s\\n' hello"]);
  });

  it("refuses a capability-bearing command where the gateway has no identity", async () => {
    const augmentEnvironment = vi.fn(async ({ env }) => env);

    await expect(prepareAgentExecRuntime({ ...baseParams(), platform: "win32", augmentEnvironment })).rejects.toThrow(
      /no runtime identity on win32/u,
    );
    // Root is refused as a broker peer, so it is no identity either.
    await expect(prepareAgentExecRuntime({ ...baseParams(), getuid: () => 0, augmentEnvironment })).rejects.toThrow(
      /runs as root/u,
    );
    expect(augmentEnvironment).not.toHaveBeenCalled();
  });
});

describe("the gateway's runtime identity", () => {
  it("is the process uid on Linux, in the form the broker validates", () => {
    expect(resolveGatewayRuntimeIdentity({ platform: "linux", getuid: () => 1000 })).toEqual({
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    });
    expect(requireGatewayRuntimeIdentity("secure vault use", { platform: "linux", getuid: () => 1000 })).toEqual({
      runtimeIdentity: "uid:1000",
      runtimeUid: 1000,
    });
  });

  it("is absent for root, off Linux, and where the uid is unknown", () => {
    expect(resolveGatewayRuntimeIdentity({ platform: "linux", getuid: () => 0 })).toBeUndefined();
    expect(resolveGatewayRuntimeIdentity({ platform: "linux", getuid: () => undefined })).toBeUndefined();
    expect(resolveGatewayRuntimeIdentity({ platform: "darwin", getuid: () => 501 })).toBeUndefined();
    expect(resolveGatewayRuntimeIdentity({ platform: "win32", getuid: () => undefined })).toBeUndefined();
  });

  it("names what needed the identity and why there is none", () => {
    expect(() => requireGatewayRuntimeIdentity("secure vault use", { platform: "win32" })).toThrow(
      /secure vault use is unavailable: the gateway has no runtime identity on win32/u,
    );
    expect(describeMissingRuntimeIdentity({ platform: "linux", getuid: () => 0 })).toMatch(/root/u);
  });
});

describe("renderExecArgv", () => {
  it("quotes every element so the runner's shell execs exactly that argv", () => {
    expect(renderExecArgv(["/bin/sh", "-c", "echo 'it''s'"])).toBe(
      `exec '/bin/sh' '-c' 'echo '"'"'it'"'"''"'"'s'"'"''`,
    );
  });
});

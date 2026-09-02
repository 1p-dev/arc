import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * Flow runtime overrides for suites that assert routing, dispatch and run
 * lifecycle rather than process isolation.
 *
 * Linux mandates isolation: there is no direct spawn mode, and an isolated
 * artifact is reached over ssh as its provisioned runtime user. A developer or
 * CI host without `/usr/local/bin/runtime-principal` therefore cannot execute
 * an artifact at all, and every run is refused before it starts.
 *
 * These overrides keep the platform honest -- the suite runs as the Linux host
 * it is actually on, through the real isolation decision -- while launching the
 * artifact locally instead of over ssh. Isolation itself stays covered by the
 * gateway-level Linux tests, which run against a provisioned principal.
 */
export function localLinuxFlowRuntimeOverrides() {
  return {
    platform: "linux" as const,
    installationProfile: "vault-native" as const,
    ensurePrincipal: async () => ({
      status: "isolated" as const,
      principal: {
        agentId: "flow-test",
        principalKey: "0".repeat(64),
        username: `ocr-${"0".repeat(24)}`,
        uid: 22001,
        gid: 22001,
        homeDir: "/home/ocr-test",
        shell: "/bin/bash",
        identityFile: "/run/easy/flow-test.key",
        runtimeIdentity: "uid:22001",
      },
    }),
    spawnArtifactProcess: (params: {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    }): ChildProcessWithoutNullStreams =>
      spawn(params.command, params.args, {
        cwd: params.cwd,
        env: params.env,
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams,
  };
}

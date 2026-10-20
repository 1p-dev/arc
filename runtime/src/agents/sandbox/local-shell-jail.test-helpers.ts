import { spawnSync } from "node:child_process";
import path from "node:path";
import type { RemoteShellSandboxHandle } from "./remote-fs-bridge.js";

/** The jail's shell, run here: the remote bridge's scripts against the workspace itself. */
export function localShellJail(workspaceDir: string): RemoteShellSandboxHandle {
  return {
    remoteWorkspaceDir: workspaceDir,
    remoteAgentWorkspaceDir: path.join(path.dirname(workspaceDir), "agent-copy"),
    runRemoteShellScript: async ({ script, args, stdin, allowFailure }) => {
      const run = spawnSync(
        "/bin/sh",
        ["-c", script, "player-one-sandbox-fs", ...(args ?? [])],
        stdin === undefined ? {} : { input: stdin },
      );
      const result = {
        stdout: run.stdout ?? Buffer.alloc(0),
        stderr: run.stderr ?? Buffer.alloc(0),
        code: run.status ?? 1,
      };
      if (result.code !== 0 && !allowFailure) {
        throw new Error(`jail script failed (${result.code}): ${result.stderr.toString("utf8").trim()}`);
      }
      return result;
    },
  };
}

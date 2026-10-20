/**
 * The remote (SSH) sandbox bridge under the channel's output caps
 * (`./bounded-output.ts`): what a legitimate read past a cap answers, and what
 * each read asks the channel for.
 */
import { describe, expect, it, vi } from "vitest";
import { createSandboxedReadTool } from "../pi-tools.read.js";
import type { SandboxBackendCommandParams, SandboxBackendCommandResult } from "./backend.js";
import { BoundedOutput, SANDBOX_DEFAULT_MAX_STDOUT_BYTES } from "./bounded-output.js";
import { inMemorySandboxBridge } from "./in-memory-fs-bridge.test-helpers.js";
import { createRemoteShellSandboxFsBridge, fileTooLargeToReadWhole } from "./remote-fs-bridge.js";
import { createSandboxTestContext } from "./test-fixtures.js";

type Run = (params: SandboxBackendCommandParams) => Promise<SandboxBackendCommandResult>;

const answer = (stdout: string): SandboxBackendCommandResult => ({
  code: 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
});

/** A jail whose files are all regular, singly linked and where they are asked for; `read` answers the rest. */
function remoteBridge(read: Run) {
  const runRemoteShellScript = vi.fn<Run>(async (params) => {
    if (params.script.includes("readlink -f")) {
      return answer(`${params.args?.[0]}\n`);
    }
    if (params.script.includes('stat -c "%F|%h"')) {
      return answer("regular file|1\n");
    }
    return await read(params);
  });
  const bridge = createRemoteShellSandboxFsBridge({
    sandbox: createSandboxTestContext({
      overrides: { workspaceDir: "/host/ws", agentWorkspaceDir: "/host/ws", workspaceAccess: "rw" },
    }),
    runtime: { remoteWorkspaceDir: "/jail/ws", remoteAgentWorkspaceDir: "/jail/agent", runRemoteShellScript },
  });
  return { bridge, runRemoteShellScript };
}

describe("a whole-file read past the channel's cap", () => {
  it("says the file is too large to read whole and what to use instead", async () => {
    const { bridge } = remoteBridge(async () => {
      throw new BoundedOutput("stdout", SANDBOX_DEFAULT_MAX_STDOUT_BYTES).limitError();
    });

    await expect(bridge.readFile({ filePath: "big.log", cwd: "/host/ws" })).rejects.toThrow(
      fileTooLargeToReadWhole("big.log"),
    );
  });

  it("reaches the sandboxed read tool with that reason, its image sniff reading only the file's head", async () => {
    const files = inMemorySandboxBridge({ "big.log": Buffer.from("plain text") });
    const readFileRange = vi.fn(
      async (params: { filePath: string; cwd?: string; offset: number; length: number }) =>
        await files.readFileRange!(params),
    );
    const read = createSandboxedReadTool({
      root: "/host/ws",
      bridge: {
        ...files,
        readFileRange,
        readFile: async ({ filePath }) => {
          throw new Error(fileTooLargeToReadWhole(filePath));
        },
      },
    });

    await expect(read.execute("read", { path: "big.log" })).rejects.toThrow("file_too_large_to_read_whole");
    expect(readFileRange).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, length: 64 * 1024 }));
  });
});

describe("a range read", () => {
  it.each([
    { length: 30_000, cap: 30_000 },
    { length: 2 ** 31, cap: SANDBOX_DEFAULT_MAX_STDOUT_BYTES },
  ])("asks the channel for at most $cap bytes when $length are wanted", async ({ length, cap }) => {
    const { bridge, runRemoteShellScript } = remoteBridge(async () => answer("x"));

    await bridge.readFileRange!({ filePath: "notes.txt", cwd: "/host/ws", offset: 0, length });

    const read = runRemoteShellScript.mock.calls.find(([params]) => params.script.includes("dd if="));
    expect(read?.[0].maxStdoutBytes).toBe(cap);
  });
});

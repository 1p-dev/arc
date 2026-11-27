import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import { Readable, Writable } from "node:stream";
import { endProcessTree } from "../../process/kill-tree.js";
import { endTaggedProcesses, processIsSessions } from "./session-processes.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "./transport.js";

/** How much of the adapter's stderr is kept for explaining a failure. */
const STDERR_TAIL_CHARS = 8_192;
/** How long the adapter's tree gets on SIGTERM before SIGKILL when it is stopped. */
const STOP_GRACE_MS = 2_000;

/**
 * Starts the adapter as a child of the gateway, on this instance. Not detached: when the gateway dies the adapter's
 * stdin closes and it exits, so no adapter outlives the gateway that spoke to it (acpx's detached queue owners did).
 * The environment goes to the process alone, never to its arguments.
 */
export class LocalProcessTransport implements AcpTransport {
  constructor(private readonly deps: { spawn?: typeof spawn; endTree?: typeof endProcessTree } = {}) {}

  async open(launch: AcpLaunch): Promise<AcpChannel> {
    if (launch.relay) {
      // The gateway serves a session's relay socket here itself (`arc-mcp-relay-socket.ts`): a launch asking this
      // transport for one is a wiring fault, refused rather than started without the session's Arc MCP.
      throw new Error("A relay socket is the gateway's own on this instance; the launch must not ask for one.");
    }
    const child = (this.deps.spawn ?? spawn)(launch.command, launch.args, {
      ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    await startedOrFailed(child, launch);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // A write to an adapter that has already gone fails its stream, which the connection reads as its end.
    child.stdin.on("error", () => {});
    const exited = new Promise<number | null>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(child.exitCode);
        return;
      }
      child.once("exit", (code) => resolve(code));
    });
    const endTree = this.deps.endTree ?? endProcessTree;
    let stopping: Promise<void> | undefined;
    return {
      stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      exited,
      stderrTail: () => stderr,
      stopTagged: async (tag) =>
        child.pid === undefined ? 0 : await endTaggedProcesses({ rootPid: child.pid, tag, graceMs: STOP_GRACE_MS }),
      ownsProcess: (params) => child.pid !== undefined && processIsSessions({ rootPid: child.pid, ...params }),
      stop: () => {
        stopping ??= (async () => {
          if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
            await endTree(child.pid, { graceMs: STOP_GRACE_MS });
          }
          await exited;
        })();
        return stopping;
      },
    };
  }
}

/** Resolves once the process runs; rejects with a plain message when it could not be started (no such command). */
function startedOrFailed(child: ChildProcessWithoutNullStreams, launch: AcpLaunch): Promise<void> {
  return new Promise((resolve, reject) => {
    const onSpawn = () => {
      child.off("error", onError);
      resolve();
    };
    const onError = (error: NodeJS.ErrnoException) => {
      child.off("spawn", onSpawn);
      // Node answers a missing working folder with ENOENT too, naming the command.
      const why =
        error.code !== "ENOENT"
          ? error.message
          : launch.cwd === undefined || fs.existsSync(launch.cwd)
            ? `${launch.command} was not found`
            : `its working folder ${launch.cwd} does not exist`;
      reject(new Error(`The harness's ACP adapter could not be started: ${why}.`, { cause: error }));
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

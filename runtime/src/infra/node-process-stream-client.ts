import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  isFinalStreamError,
  nodeProcessStreamCaller,
  type NodeProcessStreamError,
  type NodeProcessStreamInvoke,
} from "./node-process-stream-call.js";
import { NodeProcessStreamInput } from "./node-process-stream-input.js";
import { registerNodeProcessStream, type NodeProcessStreamExit } from "./node-process-streams.js";
import {
  SIDEKICK_PROCESS_STREAM_KILL_VERB,
  SIDEKICK_PROCESS_STREAM_OPEN_VERB,
  SIDEKICK_PROCESS_STREAM_RENEW_MS,
  SIDEKICK_STREAM_UNKNOWN,
} from "./sidekick-process-stream.js";

export { NodeProcessStreamError, type NodeProcessStreamInvoke } from "./node-process-stream-call.js";

const log = createSubsystemLogger("node-process-stream");

/**
 * The gateway's end of a Sidekick process stream: a process on a paired
 * computer, its stdout a web `ReadableStream` and its stdin a `WritableStream`.
 * This is the engine under the ACP client's `SidekickTransport`.
 *
 * - The stream id is made here and registered before the open is sent, since
 *   the first output can beat the open's answer.
 * - Input is `NodeProcessStreamInput`: ordered writes from the acknowledged
 *   offset, and the lease renewed while idle.
 * - A drop is waited out for the reconnect window (`node-process-stream-call.ts`),
 *   then the stream is given up; the computer ends it too when its lease runs out.
 * - Output waits in the readable's queue; past its high-water mark the node
 *   event is not answered until the reader catches up, which holds the
 *   computer's sender, which stops its pipe being read. Nothing is dropped.
 *
 * Nothing here logs the command, its arguments, its environment (a harness
 * launch carries the session's model key there) or what the stream carries.
 */

export type NodeProcessStreamDeps = {
  invoke: NodeProcessStreamInvoke;
  /** Whether the computer is connected right now. */
  connected: (nodeId: string) => boolean;
  reconnectWindowMs?: number;
  renewMs?: number;
};

export type NodeProcessLaunch = { command: string; args: string[]; env: Record<string, string>; cwd: string };

export type NodeProcessStream = {
  streamId: string;
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  /** Ask the computer to end the process, and wait a bounded time for it to go. */
  stop: () => Promise<void>;
  /** The exit code, or null when it was ended by a signal, killed, refused or lost. */
  exited: Promise<number | null>;
  /** How it ended, once it has: the companion's reason, `refused`, `lost`, `broken` or `killed`. */
  endReason: () => string | undefined;
  /** The last of what the process wrote to stderr, for a failure's diagnosis. Never logged. */
  stderrTail: () => string;
};

const OPEN_TIMEOUT_MS = 30_000;
const STOP_WAIT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const DEFAULT_RECONNECT_WINDOW_MS = 60_000;
const OUTPUT_HIGH_WATER_BYTES = 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;

export async function openNodeProcessStream(
  deps: NodeProcessStreamDeps,
  nodeId: string,
  launch: NodeProcessLaunch,
): Promise<NodeProcessStream> {
  const streamId = randomUUID();
  let endReason: string | undefined;
  let stderr = Buffer.alloc(0);
  let resolveExited: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExited = resolve;
  });
  const call = nodeProcessStreamCaller({
    invoke: deps.invoke,
    connected: deps.connected,
    nodeId,
    reconnectWindowMs: deps.reconnectWindowMs ?? DEFAULT_RECONNECT_WINDOW_MS,
    ended: () => endReason !== undefined,
  });

  let readable: ReadableStreamDefaultController<Uint8Array> | undefined;
  let room: (() => void) | undefined;
  const letReaderOn = () => {
    room?.();
    room = undefined;
  };
  const stdout = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        readable = controller;
      },
      pull: letReaderOn,
    },
    { highWaterMark: OUTPUT_HIGH_WATER_BYTES, size: (chunk) => chunk.byteLength },
  );

  let input: NodeProcessStreamInput | undefined;
  let release = () => {};
  const finish = (reason: string, code: number | null, failure?: Error) => {
    if (endReason !== undefined) {
      return;
    }
    endReason = reason;
    release();
    input?.end();
    try {
      if (failure) {
        readable?.error(failure);
      } else {
        readable?.close();
      }
    } catch {
      // The reader closed it already.
    }
    letReaderOn();
    resolveExited(code);
    log.info(`process stream ended node=${nodeId} stream=${streamId} reason=${reason}`);
  };

  release = registerNodeProcessStream(streamId, {
    nodeId,
    onOutput: (stream, data) => {
      if (stream === "stderr") {
        stderr = Buffer.concat([stderr, Buffer.from(data)]).subarray(-STDERR_TAIL_BYTES);
        return;
      }
      if (endReason !== undefined || !readable) {
        return;
      }
      // Enqueued before any wait, so a resend answered early cannot overtake it.
      readable.enqueue(data);
      if ((readable.desiredSize ?? 1) > 0) {
        return;
      }
      return new Promise<void>((resolve) => {
        room = resolve;
      });
    },
    onExit: (exit: NodeProcessStreamExit) => finish(exit.reason, exit.reason === "exited" ? exit.exitCode : null),
    onBroken: (why) => finish("broken", null, new Error(`the process stream broke: ${why}`)),
  });

  const opened = await call(
    SIDEKICK_PROCESS_STREAM_OPEN_VERB,
    { streamId, command: launch.command, args: launch.args, env: launch.env, cwd: launch.cwd },
    OPEN_TIMEOUT_MS,
  );
  if (!opened.ok) {
    finish("refused", null);
    throw opened.error;
  }
  log.info(`process stream opened node=${nodeId} stream=${streamId}`);

  const stop = async () => {
    if (endReason !== undefined) {
      return;
    }
    const asked = await call(SIDEKICK_PROCESS_STREAM_KILL_VERB, { streamId, graceMs: KILL_GRACE_MS }, STOP_WAIT_MS);
    if (!asked.ok && asked.error.code !== SIDEKICK_STREAM_UNKNOWN) {
      log.warn(`process stream kill not confirmed node=${nodeId} stream=${streamId} code=${asked.error.code}`);
    }
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS))]);
    finish("killed", null);
  };

  input = new NodeProcessStreamInput({
    streamId,
    call,
    renewMs: deps.renewMs ?? SIDEKICK_PROCESS_STREAM_RENEW_MS,
    onFailed: (error: NodeProcessStreamError) => finish(isFinalStreamError(error) ? "refused" : "lost", null, error),
    onAbort: stop,
  });
  if (endReason !== undefined) {
    // It exited before it was given anything, while the open was being answered.
    input.end();
  } else {
    input.start();
  }

  return {
    streamId,
    stdin: input.writable,
    stdout,
    stop,
    exited,
    endReason: () => endReason,
    stderrTail: () => stderr.toString("utf8"),
  };
}

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { scrubExactValues } from "../vault/exact-scrub.js";
import {
  isFinalStreamError,
  nodeProcessStreamCaller,
  NodeProcessStreamError,
  type NodeProcessStreamAllowed,
  type NodeProcessStreamInvoke,
} from "./node-process-stream-call.js";
import { NodeProcessStreamInput } from "./node-process-stream-input.js";
import { NodeProcessStreamRelay } from "./node-process-stream-relay.js";
import {
  consumeNodeProcessStreamSlotReservation,
  describeSlotHolders,
  nodeProcessStreamCountForNode,
  nodeProcessStreamSlotGeneration,
  nodeProcessStreamSlotsFor,
  notifyNodeProcessStreamSlotFreed,
  onNodeProcessStreamSlotFreed,
  processStreamLogTag,
  reclaimableNodeProcessStream,
  recordNodeProcessStreamObservedLimit,
  registerNodeProcessStream,
  type NodeProcessStreamExit,
  type NodeProcessStreamHolder,
} from "./node-process-streams.js";
import type { RelayServer } from "./relay-connection.js";
import {
  readSidekickStreamLimitFromDetails,
  SIDEKICK_PROCESS_STREAM_KEY_ENV_PATTERN,
  SIDEKICK_PROCESS_STREAM_KEY_NAME_PATTERN,
  SIDEKICK_PROCESS_STREAM_KEY_PUT_VERB,
  SIDEKICK_PROCESS_STREAM_KEY_REMOVE_VERB,
  SIDEKICK_PROCESS_STREAM_KILL_VERB,
  SIDEKICK_PROCESS_STREAM_MAX_KEY_BYTES,
  SIDEKICK_PROCESS_STREAM_MAX_KEYS,
  SIDEKICK_PROCESS_STREAM_OPEN_VERB,
  SIDEKICK_PROCESS_STREAM_RENEW_MS,
  SIDEKICK_STREAM_KEY_FAILED,
  SIDEKICK_STREAM_LIMIT,
  SIDEKICK_STREAM_UNKNOWN,
} from "./sidekick-process-stream.js";

export { NodeProcessStreamError, type NodeProcessStreamInvoke } from "./node-process-stream-call.js";
export { processStreamLogTag } from "./node-process-streams.js";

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
  /** The gateway's node command policy, read before every call. */
  allowed?: NodeProcessStreamAllowed;
  reconnectWindowMs?: number;
  renewMs?: number;
  /** Bounded wait for a freed slot when `process.stream.open` hits `SIDEKICK_STREAM_LIMIT`. Default 60 s. */
  streamLimitWaitMs?: number;
  /** Initial backoff poll interval while waiting for a stream slot. Default 250 ms. */
  streamLimitPollMs?: number;
};

export type NodeProcessRelayKind = "unix" | "pipe";

export type NodeProcessLaunchKey = {
  name: string;
  env: string;
  data: Uint8Array;
};

export type NodeProcessLaunch = {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Where the process starts; omitted on Windows before a folder is known so Sidekick uses its own. */
  cwd?: string;
  /** A relay endpoint for the process (`sidekick-process-stream.ts`, "The relay"), and what serves its connections. */
  relay?: {
    env: string;
    greeting: Uint8Array;
    sameSession: boolean;
    serve: RelayServer;
    /** Which endpoint shape Sidekick answers: a POSIX Unix socket (`unix`, default) or a Windows named pipe (`pipe`). */
    kind?: NodeProcessRelayKind;
  };
  /**
   * Optional pre-spawn Vault key files staged by Sidekick before the process starts (`sidekick.process:open-keys`).
   * Source `data` buffers are zeroed in `finally` across all paths, including stream-limit retries and failures.
   */
  keys?: readonly NodeProcessLaunchKey[];
  /**
   * Who holds the stream's slot on the computer (`node-process-streams.ts`): named when the cap refuses an open, and
   * reclaimed, when idle, for an open that hit the cap. Never sent to the computer.
   */
  holder?: NodeProcessStreamHolder;
  /** Optional abort signal cancelling a stream-cap wait or open cleanly without leaking a stream. Never sent to the computer. */
  signal?: AbortSignal;
};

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
  /**
   * The last of what the process wrote to stderr, with the launch's env values
   * taken out, for a failure's diagnosis by a person. Never logged, and never
   * put in a transcript or a model's context: it is the harness's own words,
   * and can hold anything it was given.
   */
  stderrTail: () => string;
  /**
   * Hand the process a key as an owner-only file on the computer, and answer
   * its path there: how a Vault key used as a file reaches a harness on a
   * paired computer. It goes when the stream ends or the connection drops, so
   * a harness asks again if it finds it gone.
   */
  putKey: (name: string, data: Uint8Array) => Promise<string>;
  /** Take a key away, as when its grant is withdrawn. Answers whether one was there. */
  removeKey: (name: string) => Promise<boolean>;
  /** The relay socket's path on the computer, when the launch asked for one. */
  relayPath?: string;
  /** Paths answered by Sidekick for pre-spawn `launch.keys`, keyed by each key's `name`. */
  openKeyPaths?: Readonly<Record<string, string>>;
};

const OPEN_TIMEOUT_MS = 30_000;
const STOP_WAIT_MS = 15_000;
const KILL_GRACE_MS = 2_000;
const DEFAULT_RECONNECT_WINDOW_MS = 60_000;
/** An open waits for no computer: nothing runs there yet, and a harness resume has its own wait for Sidekick. */
const OPEN_CALL = { waitForComputer: false } as const;
/** A stop never waits on a reconnect: a session's stop and the gateway's close are answered at once. */
const STOP_CALL = { waitForComputer: false } as const;
const DEFAULT_STREAM_LIMIT_WAIT_MS = 60_000;
const DEFAULT_STREAM_LIMIT_POLL_MS = 250;
const MAX_STREAM_LIMIT_POLL_MS = 1_500;
const OUTPUT_HIGH_WATER_BYTES = 1024 * 1024;
/**
 * The most output the gateway holds for a reader that is behind, whatever a
 * computer sends. An honest one never gets near it (it waits for each answer);
 * past it the stream ends rather than the gateway's memory growing.
 */
const OUTPUT_HARD_CAP_BYTES = 4 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;

/** Wait until either a stream on `nodeId` ends past `seenGeneration`, `signal` aborts, or `delayMs` elapses. */
async function waitForStreamSlot(
  nodeId: string,
  delayMs: number,
  seenGeneration: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || nodeProcessStreamSlotGeneration(nodeId) !== seenGeneration) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const unsubscribe = onNodeProcessStreamSlotFreed(nodeId, done);
    const timer = setTimeout(done, delayMs);
    if (signal) {
      if (signal.aborted) {
        done();
        return;
      }
      signal.addEventListener("abort", done, { once: true });
    }
    if (nodeProcessStreamSlotGeneration(nodeId) !== seenGeneration) {
      done();
    }
  });
}

/**
 * Let go of the idle stream on `nodeId` idle longest, for an open the cap refused. True when one was ended, so the
 * open is asked again at once. Logged at warn with the owner let go, since its next use starts it again.
 */
async function reclaimSlot(nodeId: string, forStreamId: string, forOwner: string | undefined): Promise<boolean> {
  const victim = reclaimableNodeProcessStream({
    nodeId,
    exceptStreamId: forStreamId,
    ...(forOwner !== undefined ? { exceptOwner: forOwner } : {}),
  });
  if (!victim) {
    return false;
  }
  log.warn(
    `evt=process-stream-slot-reclaimed node=${nodeId} stream=${processStreamLogTag(victim.streamId)} owner=${victim.holder.owner} idleMs=${Math.max(0, Date.now() - victim.idleSince)} for=${forOwner ?? "unnamed"}`,
  );
  try {
    await victim.holder.reclaim();
  } catch (error) {
    log.warn(
      `evt=process-stream-slot-reclaim-failed node=${nodeId} owner=${victim.holder.owner} error=${JSON.stringify(String(error))}`,
    );
    return false;
  }
  return true;
}

export { describeSlotHolders };

export async function openNodeProcessStream(
  deps: NodeProcessStreamDeps,
  nodeId: string,
  launch: NodeProcessLaunch,
): Promise<NodeProcessStream> {
  const streamId = randomUUID();
  const tag = processStreamLogTag(streamId);
  let endReason: string | undefined;
  let stderr = Buffer.alloc(0);
  let resolveExited: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExited = resolve;
  });
  const call = nodeProcessStreamCaller({
    invoke: deps.invoke,
    connected: deps.connected,
    allowed: deps.allowed,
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
      // The reader is done with it: so is the computer.
      cancel: () => stop(),
    },
    { highWaterMark: OUTPUT_HIGH_WATER_BYTES, size: (chunk) => chunk.byteLength },
  );

  let input: NodeProcessStreamInput | undefined;
  const relay = launch.relay ? new NodeProcessStreamRelay({ streamId, call, serve: launch.relay.serve }) : undefined;
  let release = () => {};
  let streamOpen = false;
  /** Set once the computer has answered the open; the gateway's close calls it through the registry. */
  let stopOpened: (() => Promise<void>) | undefined;
  /**
   * End this side. `tellComputer` is for an end the computer did not report
   * (a break, a lost connection, a refusal after the open): it is asked to
   * end the process too, once, rather than leaving a harness running with
   * nobody reading it.
   */
  const finish = (reason: string, code: number | null, failure?: Error, tellComputer = false, errorCode?: string) => {
    if (endReason !== undefined) {
      return;
    }
    endReason = reason;
    release();
    if (streamOpen) {
      notifyNodeProcessStreamSlotFreed(nodeId);
    }
    relay?.end();
    if (tellComputer && streamOpen) {
      void call(SIDEKICK_PROCESS_STREAM_KILL_VERB, { streamId, graceMs: 0 }, STOP_WAIT_MS, STOP_CALL);
    }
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
    log.info(
      `process stream ended node=${nodeId} stream=${tag} reason=${reason}${errorCode ? ` code=${errorCode}` : ""}`,
    );
  };

  const consumedReservation = launch.holder?.owner
    ? consumeNodeProcessStreamSlotReservation(nodeId, launch.holder.owner)
    : undefined;
  release = registerNodeProcessStream(streamId, {
    nodeId,
    ...(launch.holder ? { holder: launch.holder } : {}),
    onOutput: (stream, data) => {
      if (stream === "stderr") {
        stderr = Buffer.concat([stderr, Buffer.from(data)]).subarray(-STDERR_TAIL_BYTES);
        return;
      }
      if (endReason !== undefined || !readable) {
        return;
      }
      const queued = OUTPUT_HIGH_WATER_BYTES - (readable.desiredSize ?? OUTPUT_HIGH_WATER_BYTES);
      if (queued + data.byteLength > OUTPUT_HARD_CAP_BYTES) {
        finish("broken", null, new Error("the computer sent more output than the gateway holds"), true);
        return;
      }
      readable.enqueue(data);
      if ((readable.desiredSize ?? 1) > 0) {
        return;
      }
      return new Promise<void>((resolve) => {
        room = resolve;
      });
    },
    ...(relay ? { onRelay: (conn: number, data: Uint8Array | null) => relay.onEvent(conn, data) } : {}),
    onExit: (exit: NodeProcessStreamExit) => finish(exit.reason, exit.reason === "exited" ? exit.exitCode : null),
    onBroken: (why) => finish("broken", null, new Error(`the process stream broke: ${why}`), true),
    stop: async () => {
      await stopOpened?.();
    },
  });

  let encodedKeys: Array<{ name: string; env: string; data: string }> | undefined;
  let requestedKeyNames: string[] = [];
  const openParams: Record<string, unknown> = {
    streamId,
    command: launch.command,
    args: launch.args,
    env: launch.env,
    ...(launch.cwd !== undefined ? { cwd: launch.cwd } : {}),
    ...(launch.relay
      ? {
          relay: {
            env: launch.relay.env,
            greeting: Buffer.from(launch.relay.greeting).toString("base64"),
            sameSession: launch.relay.sameSession,
          },
        }
      : {}),
  };
  const zeroOpenKeys = () => {
    if (encodedKeys) {
      for (const entry of encodedKeys) {
        entry.data = "";
      }
      encodedKeys.length = 0;
    }
    delete openParams.keys;
    if (launch.keys) {
      for (const entry of launch.keys) {
        entry.data.fill(0);
      }
    }
  };
  let opened: Awaited<ReturnType<typeof call>>;
  let waitedForSlot = false;
  try {
    if (launch.keys && launch.keys.length > 0) {
      encodedKeys = prepareOpenKeys(launch.keys, launch.env, launch.relay?.env);
      requestedKeyNames = encodedKeys.map((entry) => entry.name);
      openParams.keys = encodedKeys;
    }
    const limitWaitMs = Math.max(0, deps.streamLimitWaitMs ?? DEFAULT_STREAM_LIMIT_WAIT_MS);
    const basePollMs = Math.max(1, deps.streamLimitPollMs ?? DEFAULT_STREAM_LIMIT_POLL_MS);
    const limitGiveUpAt = Date.now() + limitWaitMs;
    let reclaimed = consumedReservation?.reclaimed === true;
    let pollMs = basePollMs;
    if (launch.signal?.aborted) {
      throw new NodeProcessStreamError("ABORTED", "process stream open aborted");
    }
    const noteStreamLimitRefusal = (answer: Awaited<ReturnType<typeof call>>) => {
      if (!answer.ok && answer.error.code === SIDEKICK_STREAM_LIMIT) {
        const observed = readSidekickStreamLimitFromDetails(answer.error.details);
        if (observed !== undefined) {
          recordNodeProcessStreamObservedLimit(nodeId, observed);
        }
      }
    };
    let genBeforeOpen = nodeProcessStreamSlotGeneration(nodeId);
    opened = await call(SIDEKICK_PROCESS_STREAM_OPEN_VERB, openParams, OPEN_TIMEOUT_MS, OPEN_CALL);
    noteStreamLimitRefusal(opened);
    // Only `process.stream.open` waits out Sidekick's per-connection stream cap (`SIDEKICK_STREAM_LIMIT`): after a roll
    // old streams drain and short-lived setup streams exit within seconds, so waiting for a slot lets resuming sessions
    // proceed instead of failing immediately. Every other `SIDEKICK_*` refusal stays final, and a lost computer or
    // aborted caller gives up.
    while (
      !opened.ok &&
      opened.error.code === SIDEKICK_STREAM_LIMIT &&
      endReason === undefined &&
      !launch.signal?.aborted &&
      deps.connected(nodeId) &&
      Date.now() < limitGiveUpAt
    ) {
      if (!waitedForSlot) {
        waitedForSlot = true;
        const gatewayTrackedStreams = Math.max(0, nodeProcessStreamCountForNode(nodeId) - 1);
        log.info(
          `evt=process-stream-wait-slot node=${nodeId} stream=${tag} gatewayTrackedStreams=${gatewayTrackedStreams}`,
        );
      }
      // The cap is full: the stream of the holder idle longest is let go for this one, never one in use. Its owner
      // starts it again at its next use, as after a restart. One per open: a slot still ending on the computer is
      // waited for below, rather than letting go of every idle session in turn.
      if (!reclaimed && (await reclaimSlot(nodeId, streamId, launch.holder?.owner))) {
        reclaimed = true;
        if (launch.signal?.aborted || !deps.connected(nodeId)) {
          break;
        }
        genBeforeOpen = nodeProcessStreamSlotGeneration(nodeId);
        opened = await call(SIDEKICK_PROCESS_STREAM_OPEN_VERB, openParams, OPEN_TIMEOUT_MS, OPEN_CALL);
        noteStreamLimitRefusal(opened);
        continue;
      }
      if (nodeProcessStreamSlotGeneration(nodeId) === genBeforeOpen) {
        const remaining = limitGiveUpAt - Date.now();
        if (remaining <= 0) {
          break;
        }
        const delayMs = Math.min(remaining, Math.max(1, Math.round(pollMs * (0.75 + Math.random() * 0.5))));
        await waitForStreamSlot(nodeId, delayMs, genBeforeOpen, launch.signal);
        pollMs = Math.min(Math.max(basePollMs, MAX_STREAM_LIMIT_POLL_MS), pollMs * 2);
      }
      if (endReason !== undefined || launch.signal?.aborted || !deps.connected(nodeId) || Date.now() >= limitGiveUpAt) {
        break;
      }
      genBeforeOpen = nodeProcessStreamSlotGeneration(nodeId);
      opened = await call(SIDEKICK_PROCESS_STREAM_OPEN_VERB, openParams, OPEN_TIMEOUT_MS, OPEN_CALL);
      noteStreamLimitRefusal(opened);
    }
  } catch (error) {
    finish("refused", null);
    throw error;
  } finally {
    zeroOpenKeys();
  }
  if (!opened.ok) {
    if (launch.signal?.aborted) {
      finish("aborted", null, undefined, false, "ABORTED");
      throw new NodeProcessStreamError("ABORTED", "process stream open aborted");
    }
    finish("refused", null, undefined, false, opened.error.code);
    if (opened.error.code === SIDEKICK_STREAM_LIMIT) {
      const slots = nodeProcessStreamSlotsFor(nodeId);
      log.warn(
        `evt=process-stream-limit-refused node=${nodeId} stream=${tag} waited=${waitedForSlot} gatewayTrackedStreams=${slots.count} holders=${JSON.stringify(slots.owners)} unnamed=${slots.unnamed}`,
      );
      throw new NodeProcessStreamError(
        SIDEKICK_STREAM_LIMIT,
        `${opened.error.message.replace(/\.*$/u, "")}. ${describeSlotHolders(slots.owners, slots.unnamed)}`,
        opened.error.details,
      );
    }
    throw opened.error;
  }
  streamOpen = true;
  if (launch.signal?.aborted) {
    // Aborted while `process.stream.open` was already in flight: kill the stream on the computer immediately so no slot leaks.
    finish("aborted", null, undefined, true, "ABORTED");
    throw new NodeProcessStreamError("ABORTED", "process stream open aborted");
  }
  if (endReason !== undefined) {
    // The stream exited on the computer before `process.stream.open` answered, so `finish` ran before `streamOpen`
    // was set and could not wake slot waiters yet.
    notifyNodeProcessStreamSlotFreed(nodeId);
  }
  const relayPath = launch.relay ? readRelayPath(opened.payload.relayPath, launch.relay.kind) : undefined;
  if (launch.relay && !relayPath) {
    // Started there without a socket its bridge can reach: ended there too, rather than run without Arc's MCP.
    finish("broken", null, undefined, true);
    throw new NodeProcessStreamError("SIDEKICK_STREAM_RELAY_FAILED", "the computer answered no relay socket");
  }
  const openKeyPaths =
    requestedKeyNames.length > 0 ? readOpenKeyPaths(opened.payload.keyPaths, requestedKeyNames) : undefined;
  if (requestedKeyNames.length > 0 && !openKeyPaths) {
    finish("broken", null, undefined, true);
    throw new NodeProcessStreamError(SIDEKICK_STREAM_KEY_FAILED, "the computer answered missing or invalid key paths");
  }
  log.info(`process stream opened node=${nodeId} stream=${tag}`);

  const stop = async () => {
    if (endReason !== undefined) {
      return;
    }
    const asked = await call(
      SIDEKICK_PROCESS_STREAM_KILL_VERB,
      { streamId, graceMs: KILL_GRACE_MS },
      STOP_WAIT_MS,
      STOP_CALL,
    );
    if (!asked.ok && asked.error.code !== SIDEKICK_STREAM_UNKNOWN) {
      log.warn(`process stream kill not confirmed node=${nodeId} stream=${tag} code=${asked.error.code}`);
    }
    // A kill that never left (the computer is away) has no exit to wait for: Sidekick's lease ends the process there.
    if (asked.ok || deps.connected(nodeId)) {
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS))]);
    }
    finish("killed", null);
  };
  stopOpened = stop;

  input = new NodeProcessStreamInput({
    streamId,
    call,
    renewMs: deps.renewMs ?? SIDEKICK_PROCESS_STREAM_RENEW_MS,
    onFailed: (error: NodeProcessStreamError) => {
      const reason =
        error.code === SIDEKICK_STREAM_UNKNOWN ? "stream-unknown" : isFinalStreamError(error) ? "refused" : "lost";
      finish(reason, null, error, true, error.code);
    },
    onAbort: stop,
  });
  if (endReason !== undefined) {
    // It exited before it was given anything, while the open was being answered.
    input.end();
  } else {
    input.start();
  }

  const keyName = (name: string) => {
    if (!SIDEKICK_PROCESS_STREAM_KEY_NAME_PATTERN.test(name)) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "a key name is 1 to 64 letters, digits, ., - and _");
    }
    return name;
  };
  const putKey = async (name: string, data: Uint8Array) => {
    if (data.byteLength > SIDEKICK_PROCESS_STREAM_MAX_KEY_BYTES) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "a key is at most 64 KiB");
    }
    const put = await call(
      SIDEKICK_PROCESS_STREAM_KEY_PUT_VERB,
      {
        streamId,
        name: keyName(name),
        data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
      },
      OPEN_TIMEOUT_MS,
    );
    if (!put.ok) {
      throw put.error;
    }
    return typeof put.payload.path === "string" ? put.payload.path : "";
  };
  const removeKey = async (name: string) => {
    const removed = await call(
      SIDEKICK_PROCESS_STREAM_KEY_REMOVE_VERB,
      { streamId, name: keyName(name) },
      OPEN_TIMEOUT_MS,
    );
    if (!removed.ok) {
      throw removed.error;
    }
    return removed.payload.removed === true;
  };

  return {
    streamId,
    stdin: input.writable,
    stdout,
    stop,
    exited,
    endReason: () => endReason,
    stderrTail: () => scrubExactValues(stderr.toString("utf8"), Object.values(launch.env)).text,
    putKey,
    removeKey,
    ...(relayPath ? { relayPath } : {}),
    ...(openKeyPaths ? { openKeyPaths } : {}),
  };
}

/**
 * Validates and base64-encodes pre-spawn `launch.keys` against Sidekick's `process.stream.open` contract
 * (`SIDEKICK_INVALID_PARAMS` on any refusal, naming only the rule or bound and never key data or names).
 */
function prepareOpenKeys(
  keys: readonly NodeProcessLaunchKey[],
  launchEnv: Readonly<Record<string, string>>,
  relayEnv: string | undefined,
): Array<{ name: string; env: string; data: string }> {
  if (keys.length > SIDEKICK_PROCESS_STREAM_MAX_KEYS) {
    throw new NodeProcessStreamError(
      "SIDEKICK_INVALID_PARAMS",
      `at most ${SIDEKICK_PROCESS_STREAM_MAX_KEYS} keys may be opened with a stream`,
    );
  }
  const seenNames = new Set<string>();
  const seenEnvs = new Set<string>(Object.keys(launchEnv).map((key) => key.toUpperCase()));
  if (relayEnv) {
    seenEnvs.add(relayEnv.toUpperCase());
  }
  const encoded: Array<{ name: string; env: string; data: string }> = [];
  for (const key of keys) {
    if (!SIDEKICK_PROCESS_STREAM_KEY_NAME_PATTERN.test(key.name)) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "a key name is 1 to 64 letters, digits, ., - and _");
    }
    if (!SIDEKICK_PROCESS_STREAM_KEY_ENV_PATTERN.test(key.env)) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "a key env name must be a valid variable name");
    }
    if (key.data.byteLength > SIDEKICK_PROCESS_STREAM_MAX_KEY_BYTES) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "a key is at most 64 KiB");
    }
    if (seenNames.has(key.name)) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "duplicate key name in open keys");
    }
    const envUpper = key.env.toUpperCase();
    if (seenEnvs.has(envUpper)) {
      throw new NodeProcessStreamError("SIDEKICK_INVALID_PARAMS", "key env collides with another variable");
    }
    seenNames.add(key.name);
    seenEnvs.add(envUpper);
    encoded.push({
      name: key.name,
      env: key.env,
      data: Buffer.from(key.data.buffer, key.data.byteOffset, key.data.byteLength).toString("base64"),
    });
  }
  return encoded;
}

/**
 * Reads `keyPaths` from `process.stream.open`'s answer: every requested `name` must carry a non-empty string path with
 * no NUL, CR or LF bytes. Any missing or malformed entry fails closed.
 */
export function readOpenKeyPaths(
  value: unknown,
  expectedNames: readonly string[],
): Readonly<Record<string, string>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const paths: Record<string, string> = {};
  for (const name of expectedNames) {
    const raw = record[name];
    if (typeof raw !== "string" || raw.length === 0 || raw.includes("\u0000") || /[\r\n]/u.test(raw)) {
      return undefined;
    }
    paths[name] = raw;
  }
  return paths;
}

/**
 * A Windows named pipe relay made by Sidekick S1 (`\\.\pipe\sidekick-relay-<32 lowercase hex>`): 128 random bits,
 * local machine only (`\\.\pipe\`), never a stream or device id.
 */
const WINDOWS_RELAY_PIPE = /^\\\\\.\\pipe\\sidekick-relay-[0-9a-f]{32}$/u;

/**
 * A relay endpoint as the companion answers it, checked against the computer's OS:
 * - `unix` (default): POSIX absolute socket path, at most 104 bytes.
 * - `pipe` (Windows): `\\.\pipe\sidekick-relay-<32 lowercase hex>` (57 chars), never a Unix path or remote pipe.
 */
export function readRelayPath(value: unknown, kind: NodeProcessRelayKind = "unix"): string | undefined {
  if (typeof value !== "string" || value.includes("\u0000") || /[\r\n]/u.test(value)) {
    return undefined;
  }
  if (kind === "pipe") {
    return WINDOWS_RELAY_PIPE.test(value) ? value : undefined;
  }
  return value.startsWith("/") && value.length <= 104 ? value : undefined;
}

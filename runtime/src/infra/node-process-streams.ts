import { createHash } from "node:crypto";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withoutPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  SIDEKICK_PROCESS_STREAM_END_REASONS,
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_ID_PATTERN,
  SIDEKICK_PROCESS_STREAM_MAX_CHUNK_BYTES,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_PROCESS_STREAM_RELAY_EVENT,
  SIDEKICK_STREAM_LIMIT_COUNT,
} from "./sidekick-process-stream.js";

/**
 * The one place a Sidekick process stream is reachable from on the gateway.
 *
 * `process.stream.output` and `process.stream.exit` arrive as node events on
 * the node's own connection; the transport that opened the stream registers
 * its id here first, then asks the computer to open it, because the first
 * output can beat the open's answer. This seam puts the events in order and
 * hands them on: a seq already seen is dropped (the companion resends an event
 * whose answer it lost), and a gap, which the companion never makes, ends the
 * stream rather than handing on a stream with bytes missing.
 *
 * An event for an id nobody registered, or registered by another computer,
 * answers `unknown`, and the node event handler tells the companion so, which
 * ends that stream there. Nothing here logs what a stream carries.
 *
 * One event is held at a time. While the reader is behind, the answer to the
 * newest event waits, and a resend of that same event (the companion's
 * request timed out) waits with it rather than being answered at once, so an
 * honest companion never sends the next one until there is room. A next event
 * that arrives while one is held can only come from a companion that does not
 * wait, and it ends the stream: the gateway's memory is not the companion's
 * to grow.
 *
 * On `globalThis` for the reason `node-shell-runs.ts` is: the plugin loader can
 * evaluate a module twice.
 */
const NODE_PROCESS_STREAMS_KEY = Symbol.for("player-one.nodeProcessStreams");
const log = createSubsystemLogger("node-process-stream");
const NODE_PROCESS_STREAM_WAITERS_KEY = Symbol.for("player-one.nodeProcessStreamSlotWaiters");

export type NodeProcessStreamExit = {
  exitCode: number | null;
  signal: number | null;
  reason: string;
};

/**
 * Who holds a stream's slot on its computer, for the cap (`SIDEKICK_STREAM_LIMIT`): named in a refusal and in the
 * status, and, when it can be let go, reclaimed for an open that hit the cap (`node-process-stream-client.ts`).
 */
export type NodeProcessStreamHolder = {
  /** Who it is for, as a person reads it: a session key, or the harness of a shared adapter. Never a secret. */
  owner: string;
  /** The computer's name as the operator knows it, for the status; the node id stands in without one. */
  computer?: string;
  /**
   * Since when its owner has used it for nothing (epoch ms), or undefined while it is in use (a turn runs or starts on
   * it). Only an idle holder is ever reclaimed.
   */
  idleSince?: () => number | undefined;
  /**
   * Ends the process its owner keeps between uses, so the slot is free, and leaves the owner to start it again when it
   * next needs it. Called only while `idleSince` answers a time; resolves once the stream has ended.
   */
  reclaim?: () => Promise<void>;
};

export type NodeProcessStreamListener = {
  /** The computer the stream was opened on; an event from any other is not this stream's. */
  nodeId: string;
  /** Who holds its slot; a stream with none is named as unnamed and never reclaimed. */
  holder?: NodeProcessStreamHolder;
  /**
   * The next chunk, in order. A promise holds the node event's answer until it
   * settles, which is how a reader that is behind slows the computer down.
   */
  onOutput: (stream: "stdout" | "stderr", data: Uint8Array) => void | Promise<void>;
  /**
   * A relay connection's bytes, or its end (`data` null), for a stream opened with a relay. Answered at once, never
   * held: what the bytes ask for is answered later by the relay's own verbs, so a slow answer never holds the output.
   * A stream without one is broken by a relay event, which an honest companion never sends it.
   */
  onRelay?: (conn: number, data: Uint8Array | null) => void;
  /** The last event. */
  onExit: (exit: NodeProcessStreamExit) => void;
  /** The stream cannot go on: a gap in the series. The listener is released. */
  onBroken: (why: string) => void;
  /**
   * Asks the computer to end the process and waits for it to go: what the gateway's close calls for every stream
   * still registered, while the computer is still connected (`endAllNodeProcessStreams`). It goes with the entry, so a
   * stream that has ended leaves nothing behind.
   */
  stop?: () => Promise<void>;
};

type Entry = {
  listener: NodeProcessStreamListener;
  lastSeq: number;
  /** The newest output's delivery while it is held, so a resend of it waits too. */
  held?: Promise<void>;
};

const entries = resolveGlobalSingleton<Map<string, Entry>>(NODE_PROCESS_STREAMS_KEY, () => new Map<string, Entry>());
const slotState = resolveGlobalSingleton<{
  waiters: Map<string, Set<() => void>>;
  generation: Map<string, number>;
}>(NODE_PROCESS_STREAM_WAITERS_KEY, () => ({
  waiters: new Map(),
  generation: new Map(),
}));

/** Monotonic count of opened streams that have ended on `nodeId`, so slot waiters never miss a wake while an open is in flight. */
export function nodeProcessStreamSlotGeneration(nodeId: string): number {
  return slotState.generation.get(nodeId) ?? 0;
}

/**
 * Subscribe to be woken when an open process stream on `nodeId` ends and frees a slot on its Sidekick connection.
 * Returns the unsubscribe function.
 */
export function onNodeProcessStreamSlotFreed(nodeId: string, wake: () => void): () => void {
  let set = slotState.waiters.get(nodeId);
  if (!set) {
    set = new Set();
    slotState.waiters.set(nodeId, set);
  }
  set.add(wake);
  return () => {
    const current = slotState.waiters.get(nodeId);
    if (!current) {
      return;
    }
    current.delete(wake);
    if (current.size === 0) {
      slotState.waiters.delete(nodeId);
    }
  };
}

/** Notify waiters on `nodeId` that a stream occupying a slot on that computer has ended. */
export function notifyNodeProcessStreamSlotFreed(nodeId: string): void {
  slotState.generation.set(nodeId, (slotState.generation.get(nodeId) ?? 0) + 1);
  const waiters = slotState.waiters.get(nodeId);
  if (!waiters || waiters.size === 0) {
    return;
  }
  for (const wake of waiters) {
    wake();
  }
}

/** Register a stream id before it is opened; returns the release. */
export function registerNodeProcessStream(streamId: string, listener: NodeProcessStreamListener): () => void {
  if (!SIDEKICK_PROCESS_STREAM_ID_PATTERN.test(streamId)) {
    throw new Error("a process stream id is 1 to 64 letters, digits, - and _");
  }
  if (entries.has(streamId)) {
    throw new Error("a process stream by that id is already registered");
  }
  const entry: Entry = { listener, lastSeq: 0 };
  entries.set(streamId, entry);
  return () => {
    if (entries.get(streamId) === entry) {
      entries.delete(streamId);
    }
  };
}

export type NodeProcessStreamDelivery = "delivered" | "unknown";

const MAX_ENCODED_CHUNK = Math.ceil(SIDEKICK_PROCESS_STREAM_MAX_CHUNK_BYTES / 3) * 4 + 4;

/** The most a relay connection's number may be: the companion's u32. */
const MAX_RELAY_CONN = 0xffff_ffff;

/** A relay event's connection and bytes (null for its end), or undefined for one the contract does not allow. */
function readRelayEvent(payload: Record<string, unknown>): { conn: number; data: Uint8Array | null } | undefined {
  const { conn, data, closed } = payload;
  if (typeof conn !== "number" || !Number.isSafeInteger(conn) || conn < 1 || conn > MAX_RELAY_CONN) {
    return undefined;
  }
  if (closed === true && data === undefined) {
    return { conn, data: null };
  }
  if (closed !== undefined || typeof data !== "string" || data.length > MAX_ENCODED_CHUNK) {
    return undefined;
  }
  return { conn, data: Buffer.from(data, "base64") };
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * One process stream event from `nodeId`. `unknown` says this gateway holds no
 * such stream for that computer, and the companion ends it on hearing so.
 */
export async function deliverNodeProcessStreamEvent(
  nodeId: string,
  event: string,
  payload: Record<string, unknown>,
): Promise<NodeProcessStreamDelivery> {
  const streamId = typeof payload.streamId === "string" ? payload.streamId : "";
  const entry = entries.get(streamId);
  if (!entry || entry.listener.nodeId !== nodeId) {
    return "unknown";
  }
  const seq = payload.seq;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    return "unknown";
  }
  if (seq === entry.lastSeq && entry.held) {
    // Sent again while it is held: answered when it is, not before.
    await entry.held;
    return "delivered";
  }
  if (seq <= entry.lastSeq) {
    // Sent again after a drop lost its answer: it is here already.
    return "delivered";
  }
  if (entry.held) {
    entries.delete(streamId);
    withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onBroken("an event arrived while the one before it was still held"),
    );
    return "unknown";
  }
  if (seq !== entry.lastSeq + 1) {
    entries.delete(streamId);
    withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onBroken(`event ${seq} arrived after ${entry.lastSeq}`),
    );
    return "unknown";
  }
  if (event === SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT) {
    const data = typeof payload.data === "string" ? payload.data : undefined;
    if (data === undefined || data.length > MAX_ENCODED_CHUNK) {
      entries.delete(streamId);
      withoutPluginRuntimeGatewayRequestScope(() =>
        entry.listener.onBroken("an output event the contract does not allow"),
      );
      return "unknown";
    }
    entry.lastSeq = seq;
    // Process-stream bytes arrive over the node's WS connection, but stream
    // listeners (ACP turns, MCP-over-ACP, stdio-bridge relays) run under their
    // own session credentials and must never inherit role: "node" (T-1211).
    const delivering = withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onOutput(payload.stream === "stderr" ? "stderr" : "stdout", Buffer.from(data, "base64")),
    );
    if (delivering) {
      const held = delivering.finally(() => {
        if (entry.held === held) {
          entry.held = undefined;
        }
      });
      entry.held = held;
      await held;
    }
    return "delivered";
  }
  if (event === SIDEKICK_PROCESS_STREAM_RELAY_EVENT) {
    const relay = readRelayEvent(payload);
    if (!relay || !entry.listener.onRelay) {
      entries.delete(streamId);
      withoutPluginRuntimeGatewayRequestScope(() =>
        entry.listener.onBroken("a relay event the contract does not allow"),
      );
      return "unknown";
    }
    entry.lastSeq = seq;
    const onRelay = entry.listener.onRelay;
    withoutPluginRuntimeGatewayRequestScope(() => onRelay(relay.conn, relay.data));
    return "delivered";
  }
  if (event === SIDEKICK_PROCESS_STREAM_EXIT_EVENT) {
    entry.lastSeq = seq;
    entries.delete(streamId);
    withoutPluginRuntimeGatewayRequestScope(() =>
      entry.listener.onExit({
        exitCode: finiteOrNull(payload.exitCode),
        signal: finiteOrNull(payload.signal),
        // Only a reason the contract names reaches a log or a caller.
        reason: (SIDEKICK_PROCESS_STREAM_END_REASONS as readonly unknown[]).includes(payload.reason)
          ? (payload.reason as string)
          : "unknown",
      }),
    );
    return "delivered";
  }
  return "unknown";
}

/** What one computer's registered streams are held by, for a refusal and the status. */
export type NodeProcessStreamSlots = {
  nodeId: string;
  /** The computer's name, from a holder that knows it. */
  name?: string;
  count: number;
  /** The holders' owners, oldest stream first; a stream with no holder is counted in `unnamed`. */
  owners: string[];
  unnamed: number;
};

/** Every computer's registered streams, by computer: the gateway's own count, not Sidekick's. */
export function nodeProcessStreamSlots(): NodeProcessStreamSlots[] {
  const byNode = new Map<string, NodeProcessStreamSlots>();
  for (const entry of entries.values()) {
    const { nodeId, holder } = entry.listener;
    let slots = byNode.get(nodeId);
    if (!slots) {
      slots = { nodeId, count: 0, owners: [], unnamed: 0 };
      byNode.set(nodeId, slots);
    }
    slots.count += 1;
    if (holder?.computer && !slots.name) {
      slots.name = holder.computer;
    }
    if (holder?.owner) {
      slots.owners.push(holder.owner);
    } else {
      slots.unnamed += 1;
    }
  }
  return [...byNode.values()];
}

/**
 * The status line's account of paired computers' process streams: per computer, how many this gateway holds and for
 * whom. Empty when it holds none. Sidekick allows `SIDEKICK_STREAM_LIMIT_COUNT` per connection.
 */
export function describeNodeProcessStreamSlots(slots: readonly NodeProcessStreamSlots[]): string {
  if (slots.length === 0) {
    return "";
  }
  const parts = slots.map((one) => {
    const holders = [...one.owners, ...(one.unnamed > 0 ? [`${one.unnamed} with no session named`] : [])];
    return `${one.name ?? one.nodeId}: ${one.count} of ${SIDEKICK_STREAM_LIMIT_COUNT} (${holders.join(", ")})`;
  });
  return ` Process streams on paired computers: ${parts.join("; ")}.`;
}

/** One computer's registered streams; none registered answers a zero count. */
export function nodeProcessStreamSlotsFor(nodeId: string): NodeProcessStreamSlots {
  return (
    nodeProcessStreamSlots().find((slots) => slots.nodeId === nodeId) ?? { nodeId, count: 0, owners: [], unnamed: 0 }
  );
}

/**
 * The stream on `nodeId` to reclaim for an open that hit the cap: of those whose holder can be let go and is idle
 * now, the one idle longest. Never `exceptStreamId` (the open asking), nor one whose owner is `exceptOwner`.
 */
export function reclaimableNodeProcessStream(params: {
  nodeId: string;
  exceptStreamId: string;
  exceptOwner?: string;
}):
  | { streamId: string; holder: NodeProcessStreamHolder & { reclaim: () => Promise<void> }; idleSince: number }
  | undefined {
  let best: ReturnType<typeof reclaimableNodeProcessStream>;
  for (const [streamId, entry] of entries) {
    const { nodeId, holder } = entry.listener;
    if (nodeId !== params.nodeId || streamId === params.exceptStreamId || !holder?.reclaim || !holder.idleSince) {
      continue;
    }
    if (params.exceptOwner !== undefined && holder.owner === params.exceptOwner) {
      continue;
    }
    const idleSince = holder.idleSince();
    if (idleSince === undefined) {
      continue;
    }
    if (!best || idleSince < best.idleSince) {
      best = { streamId, holder: { ...holder, reclaim: holder.reclaim }, idleSince };
    }
  }
  return best;
}

/** A stream as a log line names it: never its id, which is the handle that drives it. */
export function processStreamLogTag(streamId: string): string {
  return createHash("sha256").update(streamId).digest("hex").slice(0, 10);
}

/**
 * Ends every stream still registered, all at once, each given at most `budgetMs`: the gateway's close calls it before
 * it closes the node connections, since a kill sent after them cannot reach the computer and its process would run on
 * until Sidekick's lease ends it. A stop that fails or overruns is logged once, by stream, and the rest carry on.
 * Never rejects. Answers how many it asked.
 */
export async function endAllNodeProcessStreams(params: { budgetMs: number }): Promise<number> {
  const stops = [...entries.entries()].flatMap(([streamId, entry]) =>
    entry.listener.stop ? [{ streamId, nodeId: entry.listener.nodeId, stop: entry.listener.stop }] : [],
  );
  await Promise.all(
    stops.map(async ({ streamId, nodeId, stop }) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        Promise.resolve()
          .then(stop)
          .then(
            () => "done" as const,
            (error: unknown) => {
              log.warn(
                `process stream stop failed at close node=${nodeId} stream=${processStreamLogTag(streamId)} error=${JSON.stringify(String(error))}`,
              );
              return "failed" as const;
            },
          ),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), params.budgetMs);
        }),
      ]);
      clearTimeout(timer);
      if (outcome === "timeout") {
        log.warn(
          `process stream stop still running at close after ${params.budgetMs} ms node=${nodeId} stream=${processStreamLogTag(streamId)}`,
        );
      }
    }),
  );
  return stops.length;
}

/** How many streams are registered now, for a status line and tests. */
export function nodeProcessStreamCount(): number {
  return entries.size;
}

/**
 * How many streams the gateway currently tracks as registered for `nodeId`.
 * This is a gateway-tracked diagnostic count, not authoritative Sidekick occupancy.
 */
export function nodeProcessStreamCountForNode(nodeId: string): number {
  let count = 0;
  for (const entry of entries.values()) {
    if (entry.listener.nodeId === nodeId) {
      count += 1;
    }
  }
  return count;
}

export function resetNodeProcessStreamsForTests(): void {
  entries.clear();
  slotState.waiters.clear();
  slotState.generation.clear();
}

/**
 * The process stream's wire: a process's stdin and stdout carried over the
 * WebSocket a paired Sidekick already holds, the way an ssh channel carries
 * them. It is how the gateway speaks ACP to a coding harness on another
 * computer (plan "Harness agents", 21 November 2026, decisions 10 and 11):
 * Arc's MCP travels inside that ACP connection, so no key that opens Arc's
 * tools sits on the computer.
 *
 * Part of the Sidekick contract (`sidekick-contract.ts` files the four verbs
 * under the `shell` tool and holds them to Full access). The companion's half
 * is `core/crates/stream` in the Sidekick repository, whose README section
 * "Process streams" says the same in its words, and whose
 * `core/crates/core/tests/contract.rs` pins the verbs and the cap. Both sides
 * change together.
 *
 * - `process.stream.open { streamId, command, args, env, cwd, relay?, keys? }`
 *   answers `{ streamId, pid, relayPath?, keyPaths? }`. The gateway names the
 *   stream and registers it before it asks, because the first output can arrive
 *   before the answer does. When the companion advertises
 *   `sidekick.process:open-keys`, `keys: [{ name, env, data }]` writes initial
 *   Vault key files in the stream's key folder before the process spawns, sets
 *   each `env` variable in the child's environment, and answers `keyPaths`.
 * - `process.stream.write { streamId, offset, data }`: `data` is base64 and
 *   `offset` is the input bytes already acknowledged, so a resend lands once;
 *   answers the offset the input reached. An empty write renews the lease.
 * - `process.stream.close { streamId }` is the end of the input.
 * - `process.stream.kill { streamId, graceMs }` asks, waits, then ends the tree.
 * - `process.stream.key.put { streamId, name, data }` hands the process a Vault
 *   key as an owner-only file in the stream's own folder and answers its
 *   `path`; `process.stream.key.remove { streamId, name }` takes one away when
 *   its grant is withdrawn (plan decision 14). The companion removes a
 *   stream's keys when it ends and every key when the connection drops, and
 *   sweeps the folder after a crash.
 *
 * - The relay (lane L, 22 November 2026): `process.stream.open` may take
 *   `relay: { env, greeting, sameSession }`. Before the process starts, the
 *   companion makes a Unix socket in an owner-only folder of its own, puts its
 *   path in the process's environment under `env`, and answers it as
 *   `relayPath`; whoever connects is sent `greeting` (base64, opaque) first.
 *   That is how Arc's MCP bridge on the computer reaches the gateway, which
 *   answers its lines as the session (`relay-connection.ts`); no credential
 *   goes to the computer. Each connection has a number (1, 2, ... never
 *   reused; at most 8 open), and its bytes come as node events
 *   `process.stream.relay { streamId, seq, conn, data }`, with exactly one
 *   `process.stream.relay { streamId, seq, conn, closed: true }` when it ends.
 *   `process.stream.relay.write { streamId, conn, offset, data }` answers it
 *   from the offset of that connection (the greeting does not count), as stdin
 *   writes do, and `process.stream.relay.close { streamId, conn }` ends it.
 *   With `sameSession`, only a process of the started process's own session
 *   may connect; always only one of the companion's own account. The relay
 *   goes when the stream ends; the exit implies every connection closed.
 *
 * Node events: `process.stream.output { streamId, seq, stream, data }`,
 * `process.stream.relay` as above, and, last,
 * `process.stream.exit { streamId, seq, exitCode, signal, reason }`. One series
 * of `seq` per stream; an event that did not arrive comes again with the same
 * `seq`, and a seq already seen is dropped. The gateway answers an event for a
 * stream it does not hold with `SIDEKICK_STREAM_UNKNOWN` in `details.code`, and
 * the companion ends that stream.
 */

export const SIDEKICK_PROCESS_STREAM_OPEN_VERB = "process.stream.open";
export const SIDEKICK_PROCESS_STREAM_WRITE_VERB = "process.stream.write";
export const SIDEKICK_PROCESS_STREAM_CLOSE_VERB = "process.stream.close";
export const SIDEKICK_PROCESS_STREAM_KILL_VERB = "process.stream.kill";
export const SIDEKICK_PROCESS_STREAM_KEY_PUT_VERB = "process.stream.key.put";
export const SIDEKICK_PROCESS_STREAM_KEY_REMOVE_VERB = "process.stream.key.remove";

export const SIDEKICK_PROCESS_STREAM_RELAY_WRITE_VERB = "process.stream.relay.write";
export const SIDEKICK_PROCESS_STREAM_RELAY_CLOSE_VERB = "process.stream.relay.close";

/** The verbs, in the companion's order. Full access alone admits them. */
export const SIDEKICK_PROCESS_STREAM_VERBS = [
  SIDEKICK_PROCESS_STREAM_OPEN_VERB,
  SIDEKICK_PROCESS_STREAM_WRITE_VERB,
  SIDEKICK_PROCESS_STREAM_CLOSE_VERB,
  SIDEKICK_PROCESS_STREAM_KILL_VERB,
  SIDEKICK_PROCESS_STREAM_KEY_PUT_VERB,
  SIDEKICK_PROCESS_STREAM_KEY_REMOVE_VERB,
] as const;

/** The relay's verbs, served by a companion that sends `SIDEKICK_PROCESS_STREAM_RELAY_CAP`. Full access alone admits them. */
export const SIDEKICK_PROCESS_STREAM_RELAY_VERBS = [
  SIDEKICK_PROCESS_STREAM_RELAY_WRITE_VERB,
  SIDEKICK_PROCESS_STREAM_RELAY_CLOSE_VERB,
] as const;

/** Every verb a process stream has, the relay's included. */
export const SIDEKICK_PROCESS_STREAM_ALL_VERBS = [
  ...SIDEKICK_PROCESS_STREAM_VERBS,
  ...SIDEKICK_PROCESS_STREAM_RELAY_VERBS,
] as const;

/**
 * Every process stream verb starts so, now and to come: `node.invoke` refuses any verb that does, since only the
 * gateway's own harness client drives a stream.
 */
export const SIDEKICK_PROCESS_STREAM_VERB_PREFIX = "process.stream.";

/**
 * `sidekick.process:stream`: this build serves the verbs above. Sent in every
 * mode, by the desktop companions and the Linux service alike, because it
 * describes the build and not what a person allowed. A computer whose Sidekick
 * sends neither this nor the verbs is refused a harness in plain words before
 * anything is sent.
 */
export const SIDEKICK_PROCESS_STREAM_CAP = "sidekick.process:stream";

/**
 * `sidekick.process:relay`: this build makes a relay endpoint for a stream when asked (a Unix socket on POSIX, or a
 * Windows named pipe `\\.\pipe\sidekick-relay-<32 lowercase hex>` on Windows). Without it a harness that takes Arc's
 * MCP through the bridge is refused that computer in plain words.
 */
export const SIDEKICK_PROCESS_STREAM_RELAY_CAP = "sidekick.process:relay";

/**
 * `sidekick.process:open-keys`: this build accepts optional `keys: [{ name, env, data }]` on `process.stream.open`,
 * writes them into the stream's private key folder before spawning the child process, sets each `env` variable in the
 * child's environment, and answers `keyPaths: { [name]: path }`. Sent in every mode because it describes the build.
 */
export const SIDEKICK_PROCESS_OPEN_KEYS_CAP = "sidekick.process:open-keys";

/**
 * `sidekick.process:stream-limit:<N>`: per-connection process stream limit advertised by Sidekick at connect
 * (plain base-10 positive integer in `[1, 256]`, e.g. `sidekick.process:stream-limit:48`). Older Sidekicks omit it
 * and fall back to `SIDEKICK_STREAM_LIMIT_COUNT` (16).
 */
export const SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX = "sidekick.process:stream-limit:";

export const SIDEKICK_STREAM_LIMIT_MIN = 1;
export const SIDEKICK_STREAM_LIMIT_MAX = 256;

const SIDEKICK_STREAM_LIMIT_INT_PATTERN = /^[1-9][0-9]*$/;

export const SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT = "process.stream.output";
export const SIDEKICK_PROCESS_STREAM_EXIT_EVENT = "process.stream.exit";
export const SIDEKICK_PROCESS_STREAM_RELAY_EVENT = "process.stream.relay";

/** No such stream on this connection, or not the gateway's: the companion's code, and the gateway's answer to an event. */
export const SIDEKICK_STREAM_UNKNOWN = "SIDEKICK_STREAM_UNKNOWN";
/** A write that does not start where the input has got to; `details.expected` is the offset to use. */
export const SIDEKICK_STREAM_OFFSET = "SIDEKICK_STREAM_OFFSET";
/** The stream's input is closed, or the process stopped reading it. */
export const SIDEKICK_STREAM_CLOSED = "SIDEKICK_STREAM_CLOSED";
/** The connection already has as many streams as it may (default 16; newer Sidekicks advertise `sidekick.process:stream-limit:<N>` and report `details.limit`). */
export const SIDEKICK_STREAM_LIMIT = "SIDEKICK_STREAM_LIMIT";
/**
 * How many streams one connection may hold: Sidekick's `MAX_STREAMS` (`crates/stream`), mirrored for the status line
 * only. The computer's refusal (`details.limit`) is what counts.
 */
export const SIDEKICK_STREAM_LIMIT_COUNT = 16;
/** The process did not start. */
export const SIDEKICK_STREAM_SPAWN_FAILED = "SIDEKICK_STREAM_SPAWN_FAILED";
/** A key file could not be written, removed or kept safe, or the computer has no key folder. */
export const SIDEKICK_STREAM_KEY_FAILED = "SIDEKICK_STREAM_KEY_FAILED";
/** The relay socket could not be made (its folder, its path's length, a platform without one). */
export const SIDEKICK_STREAM_RELAY_FAILED = "SIDEKICK_STREAM_RELAY_FAILED";
/** No such relay connection: never opened, closed, or a stream with no relay. */
export const SIDEKICK_STREAM_RELAY_CLOSED = "SIDEKICK_STREAM_RELAY_CLOSED";

/** What the exit's `reason` may say. */
export const SIDEKICK_PROCESS_STREAM_END_REASONS = [
  "exited",
  "killed",
  "access-withdrawn",
  "stopped",
  "lease-expired",
  "disowned",
] as const;
export type SidekickProcessStreamEndReason = (typeof SIDEKICK_PROCESS_STREAM_END_REASONS)[number];

/** The companion ends a stream nobody renewed for this long. */
export const SIDEKICK_PROCESS_STREAM_LEASE_MS = 90_000;
/** How often the gateway renews, well inside the lease. */
export const SIDEKICK_PROCESS_STREAM_RENEW_MS = 20_000;
/** The most one write may carry, decoded. */
export const SIDEKICK_PROCESS_STREAM_MAX_WRITE_BYTES = 512 * 1024;
/** The most raw output one event carries. */
export const SIDEKICK_PROCESS_STREAM_MAX_CHUNK_BYTES = 64 * 1024;
/** The most a relay's greeting may hold, decoded, and how many connections one relay serves at once. */
export const SIDEKICK_PROCESS_STREAM_MAX_RELAY_GREETING_BYTES = 2 * 1024 * 1024;
export const SIDEKICK_PROCESS_STREAM_MAX_RELAY_CONNECTIONS = 8;
/** The most a key file may hold, and how many one stream may hold. */
export const SIDEKICK_PROCESS_STREAM_MAX_KEY_BYTES = 64 * 1024;
export const SIDEKICK_PROCESS_STREAM_MAX_KEYS = 16;
/**
 * A key file's name: lowercase, never a path, never hidden, never ending in a
 * dot, never a Windows device name (the companion's `valid_key_name`).
 */
export const SIDEKICK_PROCESS_STREAM_KEY_NAME_PATTERN =
  /^(?!\.)(?!.*\.$)(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[a-z0-9._-]{1,64}$/;
/**
 * An environment variable name for a pre-spawn key (`valid_env_name` in Sidekick's `crates/stream/src/params.rs`).
 */
export const SIDEKICK_PROCESS_STREAM_KEY_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/**
 * A stream id: what both sides accept. Lowercase only, so a case-insensitive
 * file system never takes two for one; `randomUUID` is lowercase.
 */
export const SIDEKICK_PROCESS_STREAM_ID_PATTERN = /^[a-z0-9_-]{1,64}$/;

/** Does this computer's Sidekick carry process streams, from what it declared at connect? */
export function sidekickNodeServesProcessStreams(node: {
  caps?: readonly string[];
  commands?: readonly string[];
}): boolean {
  const caps = node.caps ?? [];
  const commands = node.commands ?? [];
  return (
    caps.includes(SIDEKICK_PROCESS_STREAM_CAP) && SIDEKICK_PROCESS_STREAM_VERBS.every((verb) => commands.includes(verb))
  );
}

/** Does this computer's Sidekick make a relay socket for a stream, from what it declared at connect? */
export function sidekickNodeServesProcessStreamRelay(node: {
  caps?: readonly string[];
  commands?: readonly string[];
}): boolean {
  const commands = node.commands ?? [];
  return (
    sidekickNodeServesProcessStreams(node) &&
    (node.caps ?? []).includes(SIDEKICK_PROCESS_STREAM_RELAY_CAP) &&
    SIDEKICK_PROCESS_STREAM_RELAY_VERBS.every((verb) => commands.includes(verb))
  );
}

/** Does this computer's Sidekick accept pre-spawn keys on `process.stream.open`, from what it declared at connect? */
export function sidekickNodeServesProcessStreamOpenKeys(node: {
  caps?: readonly string[];
  commands?: readonly string[];
}): boolean {
  return sidekickNodeServesProcessStreams(node) && (node.caps ?? []).includes(SIDEKICK_PROCESS_OPEN_KEYS_CAP);
}

/**
 * Validates a Sidekick process-stream limit (from a node cap or a `SIDEKICK_STREAM_LIMIT` refusal's `details.limit`).
 * Accepts only integers in `[1, 256]` (and plain base-10 integer strings with no whitespace, sign, or leading zeros);
 * rejects anything else so nonsense values fall back cleanly.
 */
export function parseSidekickProcessStreamLimit(value: unknown): number | undefined {
  let n: number;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      return undefined;
    }
    n = value;
  } else if (typeof value === "string") {
    if (!SIDEKICK_STREAM_LIMIT_INT_PATTERN.test(value)) {
      return undefined;
    }
    n = Number(value);
  } else {
    return undefined;
  }
  if (!Number.isSafeInteger(n) || n < SIDEKICK_STREAM_LIMIT_MIN || n > SIDEKICK_STREAM_LIMIT_MAX) {
    return undefined;
  }
  return n;
}

/** Reads the per-connection stream limit advertised in a node's caps (`sidekick.process:stream-limit:<N>`), or undefined. */
export function readSidekickProcessStreamLimitFromCaps(caps: readonly string[] | undefined): number | undefined {
  if (!Array.isArray(caps)) {
    return undefined;
  }
  for (const cap of caps) {
    if (typeof cap !== "string" || !cap.startsWith(SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX)) {
      continue;
    }
    const parsed = parseSidekickProcessStreamLimit(cap.slice(SIDEKICK_PROCESS_STREAM_LIMIT_CAP_PREFIX.length));
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

/** Reads `details.limit` from a `SIDEKICK_STREAM_LIMIT` refusal's details object, bounded to `[1, 256]`. */
export function readSidekickStreamLimitFromDetails(details: unknown): number | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  return parseSidekickProcessStreamLimit((details as { limit?: unknown }).limit);
}

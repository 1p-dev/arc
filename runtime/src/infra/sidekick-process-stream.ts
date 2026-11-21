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
 * - `process.stream.open { streamId, command, args, env, cwd }` answers
 *   `{ streamId, pid }`. The gateway names the stream and registers it before
 *   it asks, because the first output can arrive before the answer does.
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
 * Node events: `process.stream.output { streamId, seq, stream, data }` and, last,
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

/** The verbs, in the companion's order. Full access alone admits them. */
export const SIDEKICK_PROCESS_STREAM_VERBS = [
  SIDEKICK_PROCESS_STREAM_OPEN_VERB,
  SIDEKICK_PROCESS_STREAM_WRITE_VERB,
  SIDEKICK_PROCESS_STREAM_CLOSE_VERB,
  SIDEKICK_PROCESS_STREAM_KILL_VERB,
  SIDEKICK_PROCESS_STREAM_KEY_PUT_VERB,
  SIDEKICK_PROCESS_STREAM_KEY_REMOVE_VERB,
] as const;

/**
 * `sidekick.process:stream`: this build serves the verbs above. Sent in every
 * mode, by the desktop companions and the Linux service alike, because it
 * describes the build and not what a person allowed. A computer whose Sidekick
 * sends neither this nor the verbs is refused a harness in plain words before
 * anything is sent.
 */
export const SIDEKICK_PROCESS_STREAM_CAP = "sidekick.process:stream";

export const SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT = "process.stream.output";
export const SIDEKICK_PROCESS_STREAM_EXIT_EVENT = "process.stream.exit";

/** No such stream on this connection, or not the gateway's: the companion's code, and the gateway's answer to an event. */
export const SIDEKICK_STREAM_UNKNOWN = "SIDEKICK_STREAM_UNKNOWN";
/** A write that does not start where the input has got to; `details.expected` is the offset to use. */
export const SIDEKICK_STREAM_OFFSET = "SIDEKICK_STREAM_OFFSET";
/** The stream's input is closed, or the process stopped reading it. */
export const SIDEKICK_STREAM_CLOSED = "SIDEKICK_STREAM_CLOSED";
/** The connection already has as many streams as it may (16). */
export const SIDEKICK_STREAM_LIMIT = "SIDEKICK_STREAM_LIMIT";
/** The process did not start. */
export const SIDEKICK_STREAM_SPAWN_FAILED = "SIDEKICK_STREAM_SPAWN_FAILED";
/** A key file could not be written, removed or kept safe, or the computer has no key folder. */
export const SIDEKICK_STREAM_KEY_FAILED = "SIDEKICK_STREAM_KEY_FAILED";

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

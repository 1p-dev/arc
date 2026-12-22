/**
 * How Arc's ACP client reaches a harness's adapter: a byte stream each way and a way to end it (round contract 5).
 * `LocalProcessTransport` (`transport-local.ts`) spawns the adapter on this instance; `SidekickTransport`
 * (`transport-sidekick.ts`) carries the same streams to a process on a computer paired through Sidekick. The client speaks ACP over whichever it is given and never
 * knows which.
 */

import type { NodeProcessStreamHolder } from "../../infra/node-process-streams.js";
import type { RelayServer } from "../../infra/relay-connection.js";

/** What to start: the adapter's command and arguments, its whole environment, and its working folder. */
export type AcpLaunch = {
  command: string;
  args: string[];
  /**
   * The process's whole environment. It may hold a session's endpoint key: a transport hands it to the process and
   * nowhere else, never to a command line, a log or an error message.
   */
  env: Record<string, string>;
  /**
   * Where the process starts. Omitted only for a short helper on a Windows computer before its home is known:
   * Sidekick then starts it in its own folder, since `/` is refused there.
   */
  cwd?: string;
  /**
   * A relay socket for the process, where the transport makes it (Sidekick's, on a paired computer): the session's
   * own process gets the session's Arc MCP relay (`arc-mcp.ts`). On this instance the gateway serves the socket
   * itself, so a launch here carries none.
   */
  relay?: AcpLaunchRelay;
  /**
   * Optional pre-spawn Vault key files staged by Sidekick before the process starts (`sidekick.process:open-keys`).
   * Transports zero `data` buffers in `finally` across all paths, including refusals and retries.
   */
  keys?: readonly AcpLaunchKey[];
  /**
   * Who the process is for, where the transport counts it against a cap (a paired computer's process streams,
   * `infra/node-process-streams.ts`): named when the cap refuses a start, and let go while idle for a start that hit
   * it. A transport with no cap ignores it.
   */
  holder?: NodeProcessStreamHolder;
  /** Optional abort signal cancelling a stream-cap wait or open without leaking a stream. */
  signal?: AbortSignal;
};

/** One pre-spawn Vault key file passed on `AcpLaunch.keys`. */
export type AcpLaunchKey = {
  name: string;
  env: string;
  data: Uint8Array;
};

/**
 * A relay socket the transport makes before the process starts and names in its environment: whoever connects to it
 * gets `greeting` first, then is served by `serve`, connection by connection.
 */
export type AcpLaunchRelay = {
  /** The variable the socket's path goes in. */
  env: string;
  greeting: Uint8Array;
  /** Only processes in the started process's own session may connect (its harness does not `setsid` them). */
  sameSession: boolean;
  serve: RelayServer;
};

/** A started adapter: its stdin and stdout, how to end it, and when it ended. */
export type AcpChannel = {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  /** Ends the process and everything it started; resolves once they are gone. Safe to call twice. */
  stop(): Promise<void>;
  /** Resolves with its exit code once it ended, or null when a signal or a lost link ended it. */
  exited: Promise<number | null>;
  /**
   * Why it ended, in words for a person, once `exited` has resolved, where the transport knows more than the exit
   * code: a lost link to the computer, or the computer's own end of it. Undefined when the exit code says it all, and
   * absent where the transport knows nothing more (a local process). Names the computer by its display name only.
   */
  describeEnd?: () => string | undefined;
  /**
   * The end of what it wrote to stderr, for explaining a failure (an npm fetch that failed, a login it lacks). May be
   * absent where the transport carries no stderr. Never logged whole.
   */
  stderrTail?: () => string;
  /**
   * Ends the processes under the adapter that carry `name=value` in their environment: one session's own processes
   * in an adapter that serves many (`session-processes.ts`). Resolves with how many were ended. Absent where the
   * transport cannot see the processes; the client then closes the session over ACP alone.
   */
  stopTagged?: (tag: { name: string; value: string }) => Promise<number>;
  /**
   * Whether a process on the adapter's machine is one of a session's own under the adapter (`processIsSessions` in
   * `session-processes.ts`). Absent where the transport cannot see the processes: none is then a session's.
   */
  ownsProcess?: (params: {
    pid: number;
    tag: { name: string; value: string };
    wholeTree: boolean;
    startedBy?: number;
  }) => boolean;
  /**
   * Hands the process a key as an owner-only file on its machine and answers the path there, or takes one away: a
   * Sidekick stream's key verbs (lane E's `putKey`, `removeKey`; the names are lowercase). Absent on this instance,
   * where the Vault's own launcher writes a session's key files.
   */
  keyFiles?: AcpChannelKeyFiles;
  /** The relay socket's path on the process's machine, when the launch asked for one. */
  relayPath?: string;
  /** Paths answered by the transport for pre-spawn `launch.keys`, keyed by each key's `name`. */
  openKeyPaths?: Readonly<Record<string, string>>;
};

export type AcpChannelKeyFiles = {
  putKey(name: string, data: Uint8Array): Promise<string>;
  removeKey(name: string): Promise<boolean>;
};

export interface AcpTransport {
  open(launch: AcpLaunch): Promise<AcpChannel>;
}

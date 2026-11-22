/**
 * How Arc's ACP client reaches a harness's adapter: a byte stream each way and a way to end it (round contract 5).
 * `LocalProcessTransport` (`transport-local.ts`) spawns the adapter on this instance; `SidekickTransport`
 * (`transport-sidekick.ts`) carries the same streams to a process on a computer paired through Sidekick. The client speaks ACP over whichever it is given and never
 * knows which.
 */

/** What to start: the adapter's command and arguments, its whole environment, and its working folder. */
export type AcpLaunch = {
  command: string;
  args: string[];
  /**
   * The process's whole environment. It may hold a session's endpoint key: a transport hands it to the process and
   * nowhere else, never to a command line, a log or an error message.
   */
  env: Record<string, string>;
  cwd: string;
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
};

export type AcpChannelKeyFiles = {
  putKey(name: string, data: Uint8Array): Promise<string>;
  removeKey(name: string): Promise<boolean>;
};

export interface AcpTransport {
  open(launch: AcpLaunch): Promise<AcpChannel>;
}

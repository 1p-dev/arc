export type RunState = "starting" | "running" | "exiting" | "exited";

export type TerminationReason =
  | "manual-cancel"
  | "overall-timeout"
  | "no-output-timeout"
  | "memory-limit"
  | "disk-safeguard"
  | "spawn-error"
  | "signal"
  | "exit";

export type RunRecord = {
  runId: string;
  sessionId: string;
  backendId: string;
  scopeKey?: string;
  commandLabel?: string;
  /** Validated `player-one-exec-*.scope` unit name when running in a Linux systemd scope. */
  systemdScopeUnit?: string;
  pid?: number;
  processGroupId?: number;
  startedAtMs: number;
  lastOutputAtMs: number;
  createdAtMs: number;
  updatedAtMs: number;
  state: RunState;
  terminationReason?: TerminationReason;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
  memoryLimitBytes?: number;
  /** The largest proportional (PSS) process-tree sample; see `measureProcessTreeMemory`. */
  peakMemoryBytes?: number;
};

export type RunExit = {
  reason: TerminationReason;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  noOutputTimedOut: boolean;
  memoryLimitBytes?: number;
  peakMemoryBytes?: number;
};

export type ManagedRun = {
  runId: string;
  pid?: number;
  processGroupId?: number;
  startedAtMs: number;
  stdin?: ManagedRunStdin;
  wait: () => Promise<RunExit>;
  cancel: (reason?: TerminationReason) => void;
};

export type SpawnMode = "child" | "pty";

export type ManagedRunStdin = {
  write: (data: string, cb?: (err?: Error | null) => void) => void;
  end: () => void;
  destroy?: () => void;
  destroyed?: boolean;
};

export type SpawnProcessAdapter<WaitSignal = NodeJS.Signals | number | null> = {
  pid?: number;
  processGroupId?: number;
  stdin?: ManagedRunStdin;
  onStdout: (listener: (chunk: string) => void) => void;
  /** The same stdout, undecoded. Only adapters with a byte pipe offer it. */
  onStdoutBytes?: (listener: (chunk: Buffer) => void) => void;
  onStderr: (listener: (chunk: string) => void) => void;
  wait: () => Promise<{ code: number | null; signal: WaitSignal }>;
  kill: (signal?: NodeJS.Signals) => void;
  dispose: () => void;
};

type SpawnBaseInput = {
  runId?: string;
  sessionId: string;
  backendId: string;
  scopeKey?: string;
  replaceExistingScope?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  noOutputTimeoutMs?: number;
  /** Aggregate RSS limit for this process and all descendants. */
  memoryLimitBytes?: number;
  memorySampleIntervalMs?: number;
  /** Human-readable command for local resource attribution. */
  commandLabel?: string;
  /** Validated `player-one-exec-*.scope` unit name when wrapped in a Linux systemd user scope. */
  systemdScopeUnit?: string;
  /** Optional override for stopping `systemdScopeUnit` by unit name (defaults to `systemctl --user stop`). */
  stopSystemdScope?: (scopeUnit: string) => Promise<boolean>;
  /**
   * When false, stdout/stderr are streamed via callbacks only and not retained in RunExit payload.
   */
  captureOutput?: boolean;
  onStdout?: (chunk: string) => void;
  /**
   * Stdout exactly as the process wrote it, for a caller that saves it to a
   * file: the decoded `onStdout` string replaces invalid UTF-8 and can split a
   * character across chunks. A child process only; the PTY adapter has none.
   */
  onStdoutBytes?: (chunk: Buffer) => void;
  onStderr?: (chunk: string) => void;
  onCancel?: (reason: TerminationReason) => void;
};

type SpawnChildInput = SpawnBaseInput & {
  mode: "child";
  argv: string[];
  windowsVerbatimArguments?: boolean;
  input?: string;
  stdinMode?: "inherit" | "pipe-open" | "pipe-closed";
};

type SpawnPtyInput = SpawnBaseInput & {
  mode: "pty";
  ptyCommand: string;
  /** Optional full executable + args override (e.g. `systemd-run --user --scope ... -- <shell> -c <cmd>`). */
  ptyArgv?: string[];
};

export type SpawnInput = SpawnChildInput | SpawnPtyInput;

export interface ProcessSupervisor {
  spawn(input: SpawnInput): Promise<ManagedRun>;
  cancel(runId: string, reason?: TerminationReason): void;
  cancelScope(scopeKey: string, reason?: TerminationReason): void;
  cancelAll(reason?: TerminationReason): void;
  /**
   * Stops active runs that carry a validated `systemdScopeUnit` strictly by
   * systemd unit name (`systemctl --user stop <unit>`), without signaling
   * PID/PGID trees so nested scopes (such as `ops-scope.sh` `ops-*.scope`)
   * survive a gateway shutdown.
   */
  stopScopedRuns(opts?: { waitMs?: number }): Promise<string[]>;
  reconcileOrphans(): Promise<void>;
  getRecord(runId: string): RunRecord | undefined;
  listRecords(): RunRecord[];
}

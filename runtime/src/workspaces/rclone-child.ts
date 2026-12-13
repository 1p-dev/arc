/**
 * rclone as a child of the gateway.
 *
 * The workspace-sync engine used to be a separate `rclone rcd` container with
 * its own 256 MiB limit. A whole-Drive listing under `--fast-list` does not fit
 * in that, so the kernel killed the sidecar every few hours on the tenants with
 * large cloud folders (10 of 259 on 2026-08-31 .. 2026-09-13, two of them in a
 * loop). The daemon is not where the memory should be spent: a sync is a
 * short-lived batch job that runs only when a mount syncs, so the gateway spawns
 * `rclone bisync|sync` itself, one at a time through the existing sync queue,
 * and nothing runs at all for a tenant with no cloud folders.
 *
 * A child in the gateway's own container shares the gateway's memory limit, so
 * the run has to be bounded. It is bounded three ways, deliberately overlapping
 * because each one fails differently:
 *
 *   1. The gateway samples the child's RSS from /proc every second and SIGKILLs
 *      it above the ceiling. Ours to enforce, and the only one that can tell us
 *      WHY the run ended (peak RSS, which phase) so the mount can fall back to
 *      a walk instead of repeating the same doomed listing.
 *   2. The child runs under GOMEMLIMIT at 80% of the ceiling with mmap-backed,
 *      unbuffered transfers, so Go's collector works against the ceiling rather
 *      than discovering it. A normal sync never reaches (1).
 *   3. The child raises its own oom_score_adj to the maximum before exec, so if
 *      the container hits its limit anyway the kernel takes rclone and not the
 *      gateway. Unprivileged processes may always raise their own score.
 *
 * Everything here is pure or injectable: the tier rule, the headroom rule, the
 * JSON-log parser and the walk-fallback decision are plain functions, and the
 * runner takes its spawn, its /proc root and its clock from the caller, so the
 * battery exercises a real child process against a fake rclone script.
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { playerOneStatePath } from "../canon/paths.js";
import { measureProcessTreeMemory } from "../process/process-tree-memory.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

/**
 * Ceiling for one rclone child, tiered by the container's memory limit
 * (operator ruling, 2026-09-13). A 512 MiB listing is affordable beside a
 * gateway in a 2 GiB container and is not beside one in a 1 GiB container, so
 * the number cannot be a constant; it also cannot be a fraction, because the
 * gateway's own floor does not scale down with the container.
 *
 * `null` means no limit was readable -- a host without cgroups (host.example.com/mai under
 * systemd, a developer's laptop), where there is no container envelope to
 * protect and the top tier is the honest answer.
 */
export function rcloneCeilingBytes(limitBytes: number | null | undefined): number {
  if (typeof limitBytes !== "number" || !Number.isFinite(limitBytes) || limitBytes <= 0) {
    return 512 * MIB;
  }
  if (limitBytes >= 2 * GIB) {
    return 512 * MIB;
  }
  if (limitBytes > 1 * GIB) {
    return 256 * MIB;
  }
  return 128 * MIB;
}

/** Free memory required beyond the ceiling before a child is allowed to start. */
export const RCLONE_HEADROOM_MARGIN_BYTES = 128 * MIB;

/** Fraction of the ceiling handed to Go's own soft limit (see head of file). */
export const RCLONE_GOMEMLIMIT_FRACTION = 0.8;

export type RcloneMemoryPlan = {
  /** The container limit the tier came from; null when none is readable. */
  limitBytes: number | null;
  ceilingBytes: number;
  goMemLimitBytes: number;
};

export function rcloneMemoryPlan(limitBytes: number | null | undefined): RcloneMemoryPlan {
  const ceilingBytes = rcloneCeilingBytes(limitBytes);
  return {
    limitBytes: typeof limitBytes === "number" && Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : null,
    ceilingBytes,
    goMemLimitBytes: Math.floor(ceilingBytes * RCLONE_GOMEMLIMIT_FRACTION),
  };
}

export type RcloneHeadroomAssessment = {
  ok: boolean;
  /** Ceiling plus margin: what the spawn asks the container for. */
  requiredBytes: number;
  /** limit minus current; null when the cgroup could not be read. */
  availableBytes: number | null;
  /** Client-facing sentence, with the numbers, when the spawn is postponed. */
  message?: string;
};

function formatMib(bytes: number): string {
  return `${Math.round(bytes / MIB)} MB`;
}

/**
 * Is there room in the container for one more rclone?
 *
 * The ceiling says how much the child may take; this says whether the container
 * can currently give it, which is a different question on an instance whose
 * gateway is already near its limit. Postponing costs one sync interval;
 * spawning anyway costs the gateway.
 *
 * No readable cgroup means no rule: on a host without a limit there is nothing
 * to be short of, and refusing to sync on a developer's laptop because
 * /sys/fs/cgroup says nothing would be a fault invented out of ignorance.
 */
export function assessRcloneHeadroom(input: {
  limitBytes: number | null;
  currentBytes: number | null;
  ceilingBytes: number;
  marginBytes?: number;
}): RcloneHeadroomAssessment {
  const margin = input.marginBytes ?? RCLONE_HEADROOM_MARGIN_BYTES;
  const requiredBytes = input.ceilingBytes + margin;
  if (
    typeof input.limitBytes !== "number" ||
    !Number.isFinite(input.limitBytes) ||
    input.limitBytes <= 0 ||
    typeof input.currentBytes !== "number" ||
    !Number.isFinite(input.currentBytes)
  ) {
    return { ok: true, requiredBytes, availableBytes: null };
  }
  const availableBytes = Math.max(0, input.limitBytes - input.currentBytes);
  if (availableBytes >= requiredBytes) {
    return { ok: true, requiredBytes, availableBytes };
  }
  return {
    ok: false,
    requiredBytes,
    availableBytes,
    message:
      `Waiting for memory — a sync needs ${formatMib(requiredBytes)} free ` +
      `(a ${formatMib(input.ceilingBytes)} ceiling plus ${formatMib(margin)} margin) and this instance has ` +
      `${formatMib(availableBytes)} of its ${formatMib(input.limitBytes)} free. The next pass tries again.`,
  };
}

// ---------------------------------------------------------------------------
// "Waiting for memory" notes -- one per mount, in memory
// ---------------------------------------------------------------------------

export type RcloneMemoryWaitNote = {
  mountId: string;
  at: string;
  requiredBytes: number;
  availableBytes: number | null;
  message: string;
};

/**
 * Postponements are transient and per-process, so they live beside the queue
 * rather than in the database: the condition is "right now there is no room",
 * it clears the moment a pass starts, and a restart clears it honestly. Held on
 * the global for the same reason the sync queue is -- plugin code binds these
 * modules through `player-one/plugin-sdk/player-one-workspaces`, which the loader evaluates
 * in its own graph, and a mount must not be "waiting" in one graph and idle in
 * the other.
 */
const memoryWaitNotes = resolveGlobalSingleton<Map<string, RcloneMemoryWaitNote>>(
  Symbol.for("player-one.workspaces.rclone-child.memory-waits"),
  () => new Map<string, RcloneMemoryWaitNote>(),
);

export function recordRcloneMemoryWait(note: RcloneMemoryWaitNote): void {
  memoryWaitNotes.set(note.mountId, note);
}

export function clearRcloneMemoryWait(mountId: string): void {
  memoryWaitNotes.delete(mountId);
}

export function rcloneMemoryWait(mountId: string): RcloneMemoryWaitNote | undefined {
  return memoryWaitNotes.get(mountId);
}

export function resetRcloneChildStateForTests(): void {
  memoryWaitNotes.clear();
  liveChildren.clear();
}

// ---------------------------------------------------------------------------
// JSON log parsing
// ---------------------------------------------------------------------------

export type RcloneJsonStats = {
  bytes?: number;
  totalBytes?: number;
  speed?: number;
  eta?: number | null;
  transfers?: number;
  totalTransfers?: number;
  checks?: number;
  totalChecks?: number;
  errors?: number;
  lastError?: string;
  transferring?: Array<{ name?: string; size?: number; bytes?: number; percentage?: number; speed?: number }>;
};

export type RcloneLogEvent = {
  level?: string;
  msg?: string;
  object?: string;
  stats?: RcloneJsonStats;
};

/**
 * One line of `--use-json-log` stderr. rclone writes one JSON object per line;
 * anything else on that stream (a Go panic, a wrapper's own message) is not an
 * event and is returned as null so the caller can keep it as raw error text.
 */
export function parseRcloneJsonLogLine(line: string): RcloneLogEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const stats = record.stats;
  return {
    level: typeof record.level === "string" ? record.level : undefined,
    msg: typeof record.msg === "string" ? record.msg : undefined,
    object: typeof record.object === "string" ? record.object : undefined,
    stats: stats && typeof stats === "object" ? (stats as RcloneJsonStats) : undefined,
  };
}

/**
 * Go's own out-of-memory death. The kernel's OOM killer leaves no message at
 * all (the process is simply gone, signal 9), but Go dying against GOMEMLIMIT
 * or the allocator prints this before it exits, and it means the same thing as
 * a ceiling kill for the purposes of the walk fallback.
 */
export function isGoOutOfMemory(text: string | undefined | null): boolean {
  if (!text) {
    return false;
  }
  return /runtime: out of memory|out of memory: cannot allocate|fatal error: out of memory|cannot allocate memory/i.test(
    text,
  );
}

/** The phase a run was in when it ended. See {@link shouldFallBackToWalk}. */
export type RcloneRunPhase = "listing" | "transferring";

export type RcloneChildOutcome = {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Error text in rclone's own words, already trimmed; undefined on success. */
  error?: string;
  /** Positive transferred byte count only -- a zero means "not measured". */
  bytesTransferred?: number;
  peakRssBytes: number;
  ceilingBytes: number;
  /** The watchdog killed it: this is our verdict, not rclone's. */
  killedForMemory: boolean;
  /** rclone (rather than the watchdog) died for lack of memory. */
  outOfMemory: boolean;
  phase: RcloneRunPhase;
  lastStats?: RcloneJsonStats;
  /** The command's own output (lsjson, size); empty for a transfer. */
  stdout: string;
};

/**
 * Should this mount stop using `--fast-list`?
 *
 * `--fast-list` holds the whole remote listing in memory, which is precisely
 * the allocation that does not fit; the folder-by-folder walk is slower but
 * flat. The mark is only right when the run died FOR MEMORY and died before it
 * started moving files: a ceiling kill during a transfer is a different problem
 * (an oversized buffer, a runaway upload) and dropping fast-list would slow the
 * mount down for nothing.
 */
export function shouldFallBackToWalk(outcome: {
  killedForMemory: boolean;
  outOfMemory: boolean;
  phase: RcloneRunPhase;
}): boolean {
  return (outcome.killedForMemory || outcome.outOfMemory) && outcome.phase === "listing";
}

export const RCLONE_MEMORY_CEILING_ERROR = "rclone_memory_ceiling_exceeded";

export function describeCeilingKill(input: {
  peakRssBytes: number;
  ceilingBytes: number;
  phase: RcloneRunPhase;
}): string {
  return (
    `${RCLONE_MEMORY_CEILING_ERROR}: the sync was stopped at ${formatMib(input.peakRssBytes)}, ` +
    `above its ${formatMib(input.ceilingBytes)} ceiling, while ${input.phase === "listing" ? "listing the folders" : "transferring files"}.`
  );
}

// ---------------------------------------------------------------------------
// The child itself
// ---------------------------------------------------------------------------

export type RcloneChildPaths = {
  /** rclone.conf for named remotes. Empty string means memory-only config. */
  configPath: string;
  cacheDir: string;
  bisyncWorkdir: string;
  home: string;
};

/**
 * Where a child keeps its config and its bisync state.
 *
 * NEVER a literal path: the state dir is /data/state on a k8s tenant,
 * ~/.1p on host.example.com and something else again on a laptop, so it comes from the
 * one resolver. The sidecar kept these on its own PVC subPath, which the
 * gateway container cannot see, so a tenant's first pass in child mode
 * re-baselines (the ordinary, additive first pass of a pair) and every pass
 * after it reuses this workdir.
 */
export function resolveRcloneChildPaths(env: NodeJS.ProcessEnv = process.env): RcloneChildPaths {
  const home = env.WORKSPACE_SYNC_RCLONE_HOME?.trim() || playerOneStatePath("rclone");
  const cacheDir = env.WORKSPACE_SYNC_RCLONE_CACHE_DIR?.trim() || path.join(home, ".cache", "rclone");
  return {
    configPath: env.RCLONE_CONFIG?.trim() || path.join(home, "rclone.conf"),
    cacheDir,
    bisyncWorkdir: path.join(cacheDir, "bisync"),
    home,
  };
}

export function rcloneChildBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKSPACE_SYNC_RCLONE_BIN?.trim() || "rclone";
}

/**
 * Flags that keep a normal run far below the ceiling: mmap-backed allocations
 * (returned to the OS rather than held in Go's heap), no read-ahead buffer per
 * transfer, and a small Drive upload chunk -- rclone allocates one chunk buffer
 * per transfer and the default 8 MiB is sized for a dedicated CLI run.
 */
export function rcloneMemoryGuardArgs(): string[] {
  return ["--use-mmap", "--buffer-size=0", "--drive-chunk-size=4Mi"];
}

/**
 * The wrapper line. `sh` raises the child's own OOM score to the maximum and
 * then EXECS rclone, so the pid we watch and kill is rclone itself rather than
 * a shell holding it. Writing 1000 to one's own oom_score_adj is always allowed
 * (only lowering it needs privilege), and a kernel without the file leaves the
 * score alone rather than failing the sync.
 */
export const RCLONE_OOM_WRAPPER = 'echo 1000 > /proc/self/oom_score_adj 2>/dev/null || true\nexec "$0" "$@"';

export type RcloneSpawnFn = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
) => ChildProcess;

type LiveChild = {
  operationId: string;
  pid: number;
  child: ChildProcess;
  stats?: RcloneJsonStats;
  startedAt: string;
};

const liveChildren = resolveGlobalSingleton<Map<string, LiveChild>>(
  Symbol.for("player-one.workspaces.rclone-child.live"),
  () => new Map<string, LiveChild>(),
);

/** Live transfer counters for an operation being run by a child, if any. */
export function rcloneChildProgress(operationId: string): { startedAt: string; stats?: RcloneJsonStats } | undefined {
  const live = liveChildren.get(operationId);
  return live ? { startedAt: live.startedAt, stats: live.stats } : undefined;
}

export function rcloneChildIsRunning(operationId: string): boolean {
  return liveChildren.has(operationId);
}

/**
 * Kill and reap every live child. Called on gateway shutdown: an orphaned
 * rclone keeps writing into the workspace of a gateway that is no longer there,
 * and bisync leaves its lock file behind for the next pass to trip over.
 */
export function killRcloneChildren(signal: NodeJS.Signals = "SIGKILL"): number {
  let killed = 0;
  for (const live of liveChildren.values()) {
    try {
      process.kill(live.pid, signal);
      killed += 1;
    } catch {
      // already gone
    }
  }
  return killed;
}

let shutdownHooked = false;
function hookShutdownOnce(): void {
  if (shutdownHooked) {
    return;
  }
  shutdownHooked = true;
  // Additive listeners: they kill the children and return, leaving the
  // runtime's own signal handling to decide what happens to the process.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => killRcloneChildren());
  }
  process.on("exit", () => killRcloneChildren());
}

export type RunRcloneChildInput = {
  operationId: string;
  args: string[];
  ceilingBytes: number;
  goMemLimitBytes: number;
  env?: NodeJS.ProcessEnv;
  /** Additional environment variables merged onto `env` without mutating process.env. */
  extraEnv?: Readonly<Record<string, string>>;
  cwd?: string;
  binary?: string;
  /** Injected in tests; defaults to node:child_process.spawn. */
  spawn?: RcloneSpawnFn;
  /** Injected in tests; fixture directory standing in for /proc. */
  procRoot?: string;
  sampleIntervalMs?: number;
  onStats?: (stats: RcloneJsonStats) => void;
};

/** stdout is the payload of one-shot commands (lsjson, size); cap what we hold. */
const STDOUT_CAP_BYTES = 8 * 1024 * 1024;

/**
 * Run one rclone command as a child and return what happened, in the same
 * terms the rc path reported: success, an error sentence, a byte count. The
 * caller writes those into `sync_operations` exactly as it wrote the daemon's,
 * which is what makes the two paths indistinguishable to the UI.
 */
export async function runRcloneChild(input: RunRcloneChildInput): Promise<RcloneChildOutcome> {
  const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env), ...input.extraEnv };
  const paths = resolveRcloneChildPaths(env);
  env.GOMEMLIMIT = `${Math.max(1, Math.floor(input.goMemLimitBytes / MIB))}MiB`;
  // bisync derives its workdir from $HOME/.cache when --workdir is not given,
  // so HOME has to be somewhere this process can write (found live on mai,
  // 2026-07-04: with HOME unwritable every bisync dies in workdir creation).
  env.HOME = paths.home;
  const spawnFn = input.spawn ?? (nodeSpawn as unknown as RcloneSpawnFn);
  const binary = input.binary ?? rcloneChildBinary(env);
  const sampleIntervalMs = input.sampleIntervalMs ?? 1000;

  const child = spawnFn("/bin/sh", ["-c", RCLONE_OOM_WRAPPER, binary, ...input.args], { env, cwd: input.cwd });

  hookShutdownOnce();
  const startedAt = new Date().toISOString();
  const live: LiveChild = { operationId: input.operationId, pid: child.pid ?? -1, child, startedAt };
  liveChildren.set(input.operationId, live);

  let peakRssBytes = 0;
  let killedForMemory = false;
  let phase: RcloneRunPhase = "listing";
  let lastStats: RcloneJsonStats | undefined;
  let lastError: string | undefined;
  const rawTail: string[] = [];

  const noteRaw = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    rawTail.push(trimmed);
    if (rawTail.length > 20) {
      rawTail.shift();
    }
  };

  const consumeLine = (line: string): void => {
    const event = parseRcloneJsonLogLine(line);
    if (!event) {
      noteRaw(line);
      return;
    }
    if (event.stats) {
      lastStats = event.stats;
      live.stats = event.stats;
      input.onStats?.(event.stats);
      if ((event.stats.transfers ?? 0) > 0 || (event.stats.bytes ?? 0) > 0) {
        phase = "transferring";
      }
      if (typeof event.stats.lastError === "string" && event.stats.lastError.trim()) {
        lastError = event.stats.lastError.trim();
      }
    }
    if (event.level === "error" || event.level === "critical" || event.level === "fatal") {
      const text = [event.object, event.msg].filter(Boolean).join(": ").trim();
      if (text) {
        lastError = text;
        noteRaw(text);
      }
    }
  };

  const attachLines = (stream: NodeJS.ReadableStream | null): void => {
    if (!stream) {
      return;
    }
    let buffer = "";
    stream.setEncoding?.("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        consumeLine(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
      }
      if (buffer.length > 64 * 1024) {
        // A stream that never sees a newline must not grow without bound.
        consumeLine(buffer);
        buffer = "";
      }
    });
    stream.on("end", () => {
      if (buffer.trim()) {
        consumeLine(buffer);
      }
    });
  };

  // stderr carries the JSON log; stdout carries a command's own output (the
  // JSON of `lsjson`, the counts of `size`) and is never a log line.
  attachLines(child.stderr);
  let stdout = "";
  child.stdout?.setEncoding?.("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length < STDOUT_CAP_BYTES) {
      stdout += chunk;
    }
  });

  const timer = setInterval(() => {
    if (!child.pid) {
      return;
    }
    const measured = measureProcessTreeMemory(child.pid, input.procRoot ?? "/proc");
    if (!measured) {
      return;
    }
    peakRssBytes = Math.max(peakRssBytes, measured.rssBytes);
    if (measured.rssBytes > input.ceilingBytes) {
      killedForMemory = true;
      clearInterval(timer);
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // it ended between the sample and the kill
      }
    }
  }, sampleIntervalMs);
  timer.unref?.();

  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error: Error) => {
      noteRaw(error.message);
      resolve({ code: null, signal: null });
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => resolve({ code, signal }));
  });
  clearInterval(timer);
  liveChildren.delete(input.operationId);

  const rawText = rawTail.join("\n");
  const outOfMemory = isGoOutOfMemory(rawText) || isGoOutOfMemory(lastError);
  const measuredBytes = typeof lastStats?.bytes === "number" && lastStats.bytes > 0 ? lastStats.bytes : undefined;
  const ok = !killedForMemory && exit.code === 0;

  let error: string | undefined;
  if (killedForMemory) {
    error = describeCeilingKill({ peakRssBytes, ceilingBytes: input.ceilingBytes, phase });
  } else if (!ok) {
    const detail = lastError || rawText || `rclone exited with code ${exit.code ?? "unknown"}`;
    error = exit.signal ? `rclone was killed by ${exit.signal}: ${detail}` : detail;
  }

  return {
    ok,
    exitCode: exit.code,
    signal: exit.signal,
    error,
    bytesTransferred: measuredBytes,
    peakRssBytes,
    ceilingBytes: input.ceilingBytes,
    killedForMemory,
    outOfMemory,
    phase,
    lastStats,
    stdout,
  };
}

/** Create the config/cache/workdir tree a child needs. Best effort. */
export function ensureRcloneChildDirs(paths: RcloneChildPaths): void {
  for (const dir of [paths.home, paths.cacheDir, paths.bisyncWorkdir]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // A sync that cannot write its workdir fails with rclone's own message,
      // which says more than anything we could invent here.
    }
  }
}

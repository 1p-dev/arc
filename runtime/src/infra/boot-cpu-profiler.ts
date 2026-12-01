/**
 * Who held the loop during BOOT, named in code.
 *
 * `infra/loop-holders.ts` answers that question for turn time, and it answers
 * it well, but only where a call site was wrapped: the two recorders are
 * `gateway/system-entry.ts` and `sessions/session-manager-open.ts`, both of
 * them turn-time. Every boot-window line is therefore blind, and the tenant
 * tenant-1a2b3c4e showed what that costs: at 0.3.204 the gateway logged
 * `[event-loop] blocked for 9073ms` at 05:45:27 with nothing logged inside the
 * nine seconds and no suspect on the line, and the boot maximum had grown
 * 4420 -> 6320 -> 9073 ms across 0.3.202/203/204 on the same tenant data with
 * nothing saying which release had done it.
 *
 * The boot step spans (`infra/boot-profiler.ts`) cannot answer it either. They
 * are async and they overlap -- five were open across that block -- and their
 * `cpu` and `rssD` are PROCESS-WIDE deltas over each span's wall window, so on
 * an overlapping row they include work that was not that step's. A span says
 * which steps were in flight. It cannot say which synchronous slice held the
 * thread.
 *
 * So this is a sampling CPU profiler, armed for the boot window only. It is the
 * same instrument `gateway/server-methods/debug.ts` exposes on demand
 * (`debug.profile.start` / `.stop`), with three differences that make it a
 * platform instrument rather than an operator tool:
 *
 *   1. nobody arms it. There is no configuration key and no environment flag:
 *      a boot happens once, and nobody can arm an instrument for a block they
 *      have not had yet. It arms ITSELF, on the boot after a bad one -- see
 *      below;
 *   2. it is coarse (a 10 ms sampling interval, not V8's 1 ms default), which
 *      is plenty to name a frame that held the loop for a second;
 *   3. it closes itself when the boot window closes and disposes the inspector
 *      session. Afterwards the cost is one null check per monitor tick.
 *
 * NEVER a Unix signal. SIGUSR1 is an in-process reload on this runtime, so
 * "signal the gateway to open the inspector" restarts a live gateway; it did,
 * once, on a tenant. The in-process `inspector.Session` never opens a port and
 * never touches the process's signal handlers.
 *
 * -- WHY THE FRAMES ARE NAMED AT THE END AND NOT ON THE BLOCKED LINE --------
 * The obvious design is to read the samples the moment the lag monitor sees a
 * block: `Profiler.stop`, aggregate the tail, `Profiler.start` again. It was
 * built that way first and measured on a real gateway boot on this box, and the
 * measurement killed it:
 *
 *     block 1   stop 22ms   restart 210ms   aggregate 2ms   (1411 nodes)
 *     block 2   stop 38ms   restart 296ms   aggregate 2ms   (3213 nodes)
 *
 * The cost is not the stop and it is not the aggregation. It is
 * `Profiler.start`, which re-walks the heap to log every compiled function
 * whenever V8's profiler processor was torn down -- so it gets MORE expensive
 * the further into a boot it happens. A keepalive profile on a second inspector
 * session was measured as a way to keep that processor alive, and does not
 * (each session carries its own `v8::CpuProfiler`): the restart went to
 * 309-431 ms and the second sampler cost extra on top. The tenant's boot
 * carries a dozen blocks over a second, so reading at block time would have
 * added seconds of NEW blocking to the very boot it was measuring, and
 * manufactured blocked lines of its own.
 *
 * So a block is RECORDED when it happens -- its wall clock, its lag and the
 * boot steps open at that moment, all free -- and one profile runs for the
 * whole boot window and is read ONCE, at the end, with a single
 * `Profiler.stop`. Every block is then attributed by slicing that profile to
 * its wall-clock window, and the lines are printed together. One stop, no
 * restart, every block covered rather than the first few.
 *
 * -- WHERE THE WINDOW ENDS -------------------------------------------------
 * Not at the boot profiler's own wind-down: that fires 30 s after
 * gateway-warmup reports ready, which on the tenant was 05:45:22 -- before the
 * last boot spans finished at 05:45:33 and before a 1678 ms block at 05:45:31.
 * The window here ends when the LOOP says boot is over: `BOOT_CPU_QUIET_MS`
 * with no block the lag monitor thought worth a line, or
 * `BOOT_CPU_HARD_CAP_MS` from arming, whichever comes first. The monitor is
 * already ticking every 200 ms and is the only witness in the process that sees
 * the thing being measured.
 *
 * -- WHERE THE WINDOW BEGINS, AND WHEN IT OPENS AT ALL ---------------------
 * Both of these were paid for on tenant-1a2b3c4e, at 0.3.205, by a profiler that
 * armed at the CLI entry on every boot. The boot went 34.2 s -> 53.8 s, and
 * all of the growth was ahead of the plugins: core-before-plugin 22.5 s ->
 * 39.2 s while the process burned only 2.8 s more CPU. The cost is not the
 * sampling. It is thousands of ESM modules compiled with a `v8::CpuProfiler`
 * attached, on a shared vCPU that is far slower than the box the -2 percent
 * measurement was taken on. Every block the instrument then named sat at +40 s
 * or later, inside the plugin phase, so the whole of the expensive part of the
 * window held nothing anybody read.
 *
 * So, first: the window opens at `before-plugins`, where core-before-plugin
 * ends and the boot spans begin. Module loading is never profiled.
 *
 * And second: the profile runs only on the boot AFTER a bad one. Each boot
 * leaves one small record under the state dir -- when it was, the worst block
 * inside its window, and whether the profiler named that block. The next boot
 * arms when the last one blocked for `BOOT_BLOCK_ARM_THRESHOLD_MS` or more,
 * whether or not that boot named its blocks; a missing or unreadable record
 * arms nothing. So an instance pays for one diagnostic boot per bad boot, and
 * a healthy fleet never pays at all.
 *
 * "Whether or not it named them" is the 2026-09-16 correction. The rule used to
 * arm only after a bad boot with nothing named, on the reasoning that a boot
 * which named its blocks had answered the question. It had answered it for
 * ITSELF: the boot after it is a different boot, on a tenant usually a
 * different release, and on tenant-1a2b3c4e the boots after profiled ones carried
 * the worst blocks of their releases with nothing named -- 7-9 s at 0.3.208 to
 * 0.3.210 (private-repo/1p/plans/event-loop-regression-210/PLAN.md), 8580 ms at 0.3.244 (full
 * shakedown, abnormality 7). A latch that opens every other boot reads exactly
 * half the boots that matter.
 *
 * The free half runs in every boot either way. Recording a block's number and
 * the boot steps that were open at that instant costs a wall-clock read, so the
 * blocked line carries them whether or not a profile is running; when none is,
 * it says so, and says what the last boot's worst block was.
 *
 * -- WHY SELF TIME IS CHARGED TO THE NEAREST APPLICATION FRAME -------------
 * A leaf sample during a block is usually `node:fs`, `node:internal/modules/*`
 * or `(program)`, and a line that says `readFileSync node:fs:441 4210ms` names
 * the syscall rather than the caller -- the same failure as naming nobody. So
 * the primary line charges each sample's self time to the nearest APPLICATION
 * frame above it in that sample's stack, and the leaf categories that were
 * skipped go on a second line, where they say what the named code was doing.
 */

import fs from "node:fs";
import * as inspector from "node:inspector";
import path from "node:path";
import { PLAYER_ONE_PACKAGE_NAME } from "../canon/package-name.js";
import { playerOneStatePath } from "../canon/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { openBootStepNames } from "./boot-profiler.js";

/**
 * V8's default is 1000us. Ten times coarser costs ten times fewer samples and
 * still puts ~100 samples inside a one-second block, which is far more than a
 * top-three ranking needs.
 */
export const BOOT_CPU_SAMPLING_INTERVAL_US = 10_000;

/**
 * The backstop, for a gateway whose loop never goes quiet. The tenant's boot
 * takes ~77 s wall; 180 s covers a boot half again as slow as the worst one
 * measured, and after it the instrument is gone for the life of the process.
 */
export const BOOT_CPU_HARD_CAP_MS = 180_000;

/**
 * How long the loop must go without a block worth logging before the boot
 * window is declared over. Ten seconds is longer than any gap between the
 * tenant's boot blocks (its longest is 9.6 s, across the 9073 ms block itself)
 * and short enough that a quiet gateway is not sampled into its first turns.
 */
export const BOOT_CPU_QUIET_MS = 10_000;

/**
 * A block worth attributing. The lag monitor warns from 200 ms and 200 ms
 * blocks come in bursts during boot; a line each would bury the ones that
 * matter. A second is the size that has cost releases.
 */
export const BOOT_BLOCK_ATTRIBUTION_MS = 1000;

/**
 * The block that buys the next boot a profile.
 *
 * Twice the attribution threshold. A second of boot lag is common on a loaded
 * tenant and is not worth a diagnostic boot; two seconds is the size that has
 * grown release over release unexplained (4420 -> 6320 -> 9073 ms on
 * tenant-1a2b3c4e) and the size the instrument was built for.
 */
export const BOOT_BLOCK_ARM_THRESHOLD_MS = 2000;

/** The per-boot record, under the state dir so it survives the process. */
export const BOOT_CPU_RECORD_BASENAME = "boot-cpu-record.json";

/** How many application frames a block's line names. */
const TOP_FRAMES = 3;

/** How many leaf categories the second line names. */
const TOP_OTHER_FRAMES = 3;

/** How many caller frames a `callers` entry carries above its self frame. */
export const CALLER_DEPTH = 2;

/**
 * How far a block's sampled time may fall short of its lag before the line says
 * so. Ten sampling intervals: a block is measured by the monitor's clock and
 * covered by the sampler's, and the two disagree by a sample or two at each
 * edge. Real truncation -- a block older than the profile -- is short by
 * seconds, not by tens of milliseconds.
 */
const COVERAGE_TOLERANCE_MS = (BOOT_CPU_SAMPLING_INTERVAL_US / 1000) * 10;

/**
 * A bound on the record, so a pathological boot cannot grow it without limit.
 * When it is full the SMALLEST block is dropped: the worst block of the boot is
 * the one that has to survive.
 */
export const MAX_RECORDED_BOOT_BLOCKS = 24;

type BootCpuLogger = { warn?: (msg: string) => void; info?: (msg: string) => void };

/**
 * What one boot leaves for the next one. Three fields and nothing else: it is
 * read on the boot path, by a process that has not loaded its config yet.
 */
export type BootCpuRecord = {
  /** ISO wall clock at which that boot's window closed. */
  bootAt: string;
  /** The worst block the lag monitor reported inside that window, in ms. */
  maxBootBlockMs: number;
  /** Whether that boot's profiler named the blocks it recorded. */
  attributed: boolean;
};

/** A block the lag monitor reported while the profile was running. */
export type RecordedBootBlock = {
  /** 1-based, in the order the blocks happened, and stable when one is dropped. */
  index: number;
  /** Wall clock when the loop came back, i.e. the end of the block. */
  endedAtMs: number;
  /** Seconds since process start when the block ended, for reading beside the log. */
  endedAtUptimeS: number;
  lagMs: number;
  openSteps: string[];
};

type BootCpuState = {
  session: inspector.Session | null;
  /** Set once the instrument has run, so a reload never arms a second one. */
  armed: boolean;
  /**
   * Whether the boot window is open. Not the same as `session`: the window is
   * open in EVERY boot, so the blocked line carries its block number and the
   * open boot steps, and so the record for the next boot can be written. The
   * session is open only in a diagnostic boot.
   */
  windowOpen: boolean;
  /** The worst block recorded in this window, for the next boot's record. */
  maxBlockMs: number;
  /** The previous boot's record, as the arming decision read it. */
  previous: BootCpuRecord | null;
  /** Tests only: where the record lives, in place of the state dir. */
  recordPathOverride: string | null;
  armedAtMs: number;
  /** Wall clock of the last block the monitor thought worth a line. */
  lastBlockAtMs: number;
  blocks: RecordedBootBlock[];
  blocksSeen: number;
  capTimer: ReturnType<typeof setTimeout> | null;
  log: BootCpuLogger | null;
};

/**
 * On a global singleton for the same reason `loop-holders.ts` is: the shipped
 * bundle is code-split, and a module evaluated twice would give the gateway
 * entry one session and the lag monitor another -- so the profiler would be
 * live and the monitor would record into a list nobody reads, in exactly the
 * build where it matters.
 */
const state = resolveGlobalSingleton<BootCpuState>(
  Symbol.for("player-one.infra.boot-cpu-profiler"),
  (): BootCpuState => ({
    session: null,
    armed: false,
    windowOpen: false,
    maxBlockMs: 0,
    previous: null,
    recordPathOverride: null,
    armedAtMs: 0,
    lastBlockAtMs: 0,
    blocks: [],
    blocksSeen: 0,
    capTimer: null,
    log: null,
  }),
);

// ---------------------------------------------------------------------------
// The record one boot leaves for the next
// ---------------------------------------------------------------------------

/**
 * Under the state dir, never a literal path: the state dir is `~/.1p` on a
 * bare-metal host and `/data/state` on a tenant, and only the canon resolver
 * knows which. The state dir is also the only root that survives a pod roll,
 * which is what a record read by the NEXT boot needs.
 */
export function bootCpuRecordPath(): string {
  return state.recordPathOverride ?? playerOneStatePath(BOOT_CPU_RECORD_BASENAME);
}

/** Tests only: put the record somewhere a suite may write. `null` restores. */
export function setBootCpuRecordPathForTests(pathname: string | null): void {
  state.recordPathOverride = pathname;
}

/**
 * The previous boot's record, or `null` when there is not one to be had.
 *
 * Every failure answers `null` and every `null` means "do not arm": a first
 * boot on a fresh volume, a truncated write, a file from a future shape. The
 * instrument is a diagnostic, so the safe answer is the cheap one.
 */
export function readBootCpuRecord(): BootCpuRecord | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(bootCpuRecordPath(), "utf-8"));
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const raw = parsed as Partial<BootCpuRecord>;
    if (typeof raw.maxBootBlockMs !== "number" || !Number.isFinite(raw.maxBootBlockMs)) {
      return null;
    }
    if (typeof raw.attributed !== "boolean") {
      return null;
    }
    return {
      bootAt: typeof raw.bootAt === "string" ? raw.bootAt : "",
      maxBootBlockMs: raw.maxBootBlockMs,
      attributed: raw.attributed,
    };
  } catch {
    return null;
  }
}

/**
 * Whether this boot pays for a profile, given what the last one left.
 *
 * Pure, and exported, because it is the whole of the arming policy: a boot is
 * profiled when the boot before it blocked badly. Whether that boot named its
 * blocks does not enter into it -- the frames it named were its own, and this
 * boot is a different one (see the header). A healthy fleet still never pays:
 * the profile follows a bad boot, and only a bad boot.
 */
export function shouldArmBootCpuProfiler(record: BootCpuRecord | null): boolean {
  if (!record) {
    return false;
  }
  return record.maxBootBlockMs >= BOOT_BLOCK_ARM_THRESHOLD_MS;
}

/** Best effort, always: a diagnostic never gets to fail a boot. */
function writeBootCpuRecord(record: BootCpuRecord): void {
  try {
    const pathname = bootCpuRecordPath();
    fs.mkdirSync(path.dirname(pathname), { recursive: true });
    fs.writeFileSync(pathname, `${JSON.stringify(record)}\n`);
  } catch (error) {
    state.log?.warn?.(`[event-loop] boot cpu record not written: ${textFromUnknown(error)}`);
  }
}

// ---------------------------------------------------------------------------
// The V8 profile, as the Profiler domain returns it
// ---------------------------------------------------------------------------

type CallFrame = {
  functionName: string;
  scriptId?: string;
  url: string;
  /** 0-based in the protocol; printed 1-based. */
  lineNumber: number;
  columnNumber?: number;
};

type ProfileNode = { id: number; callFrame: CallFrame; hitCount?: number; children?: number[] };

export type CpuProfile = {
  nodes: ProfileNode[];
  startTime: number;
  endTime: number;
  samples?: number[];
  /** Microseconds. `timeDeltas[i]` is the interval that ends at `samples[i]`. */
  timeDeltas?: number[];
};

export type BootBlockFrame = { label: string; ms: number };

export type BootBlockSummary = {
  /** Application frames, by self time charged to the nearest one above each sample. */
  app: BootBlockFrame[];
  /**
   * This repository's own frames (dist/ or src/, never a dependency), by the
   * time they had ON THE STACK: a sample charges every distinct one above it.
   * The self-time line names what was running (a dependency's resolver, a
   * watcher's directory walk); this names the code of ours that asked for it,
   * which is the line a fix is made on.
   */
  owners: BootBlockFrame[];
  /**
   * The application frame each sample was charged to, with the nearest
   * `CALLER_DEPTH` repository frames above it (`self <- caller <- caller's
   * caller`), by self time. A self frame alone says what burned the time, not
   * who called it: on mai (30 Nov 2026) every block named the accounts store's
   * clone, from a loop nothing could name.
   */
  callers: BootBlockFrame[];
  /** The leaf categories that were skipped to get there: node internals, GC, the VM. */
  other: BootBlockFrame[];
  otherMs: number;
  /** Busy time the profile held inside the window; idle samples are not counted. */
  coveredMs: number;
  samples: number;
};

// ---------------------------------------------------------------------------
// Frame naming
// ---------------------------------------------------------------------------

const PSEUDO_FRAMES = new Set(["(root)", "(program)", "(idle)", "(garbage collector)"]);

/**
 * An application frame is one whose file this repository (or a dependency of
 * it) owns. `node:` internals and V8's pseudo-frames are not: they are what the
 * application was doing, not the code that did it.
 *
 * A native builtin carries an empty url and a real function name: `parse`
 * for JSON.parse, and `all`, `get` and `run` for node:sqlite's statement
 * methods, `lstat` and `readFileUtf8` for the fs bindings. It is what the
 * application was doing, not the code that did it, so it is NOT an
 * application frame either: the sample walks up to the caller, and the
 * builtin goes on the second line with the internals. Until 0.3.250 a builtin
 * was named on the primary line, which is how a 19 s block on tenant-1a2b3c4e
 * read `all (native) 17642ms` and a 3 s one `get (native) 3098ms`, with the
 * store method and the caller that paged the whole session store one and two
 * frames above, unnamed.
 */
/**
 * A frame from this repository's own code: a dist/ chunk or a src/ file, not a
 * dependency under node_modules and not a builtin. The owners line is built
 * from these alone, because a dependency frame (jiti's resolver, chokidar's
 * walk) says what ran and never who asked.
 */
export function isRepositoryFrame(frame: CallFrame): boolean {
  if (!isApplicationFrame(frame)) {
    return false;
  }
  const where = shortenScriptUrl(frame.url);
  return where.startsWith("dist/") || where.startsWith("src/");
}

function isApplicationFrame(frame: CallFrame): boolean {
  if (PSEUDO_FRAMES.has(frame.functionName)) {
    return false;
  }
  return frame.url !== "" && !frame.url.startsWith("node:");
}

/**
 * Strip the content hash a bundler appends to a chunk name, so
 * `dist/subsystem-p7bpNfCI.js` reads as `dist/subsystem.js` and the same frame
 * carries the same name across two builds.
 *
 * Only under a `dist/` directory, and only for an 8-character segment carrying
 * an upper-case letter: rolldown's hashes are mixed case (`p7bpNfCI`,
 * `C1p6Ubrk`, `B4G1Y-ZP`), and requiring one keeps the rule off an honest
 * lower-case name that happens to be eight letters long (`my-resolver.js`).
 */
function stripChunkHash(distRelativePath: string): string {
  const match = /^(.*)-([A-Za-z0-9_-]{8})(\.[cm]?js)$/.exec(distRelativePath);
  if (!match) {
    return distRelativePath;
  }
  const [, stem, hash, extension] = match;
  return /[A-Z]/.test(hash ?? "") ? `${stem}${extension}` : distRelativePath;
}

/**
 * The readable half of a script url. Absolute paths differ per install (an
 * image, a dev checkout, a global npm prefix), so the name is anchored on the
 * directory that says what the file IS.
 */
export function shortenScriptUrl(url: string): string {
  if (!url) {
    return "";
  }
  const scriptPath = url.replace(/^file:\/\//, "");
  const nodeModules = scriptPath.lastIndexOf("/node_modules/");
  if (nodeModules >= 0) {
    const installed = scriptPath.slice(nodeModules + "/node_modules/".length);
    // Our own package, installed: an npm-installed gateway (mai) runs from node_modules/player-one/dist, and those
    // frames are this repository's code. Read as dist/ so they count as ours (callers, owners) and carry the same
    // names as a checkout's. Without this the steady report on mai named no caller at all (T-1480b818ebe6).
    const ownDist = `${PLAYER_ONE_PACKAGE_NAME}/dist/`;
    if (installed.startsWith(ownDist)) {
      return `dist/${stripChunkHash(installed.slice(ownDist.length))}`;
    }
    return `nm:${installed}`;
  }
  const dist = scriptPath.lastIndexOf("/dist/");
  if (dist >= 0) {
    return `dist/${stripChunkHash(scriptPath.slice(dist + "/dist/".length))}`;
  }
  const src = scriptPath.lastIndexOf("/src/");
  if (src >= 0) {
    return `src/${scriptPath.slice(src + "/src/".length)}`;
  }
  if (scriptPath.startsWith("node:")) {
    return scriptPath;
  }
  return scriptPath.slice(scriptPath.lastIndexOf("/") + 1);
}

/** `functionName file:line`, or `functionName (native)` for a builtin. */
export function describeCallFrame(frame: CallFrame): string {
  const name = frame.functionName || "(anonymous)";
  const where = shortenScriptUrl(frame.url);
  return where ? `${name} ${where}:${frame.lineNumber + 1}` : `${name} (native)`;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function rank(totals: Map<string, number>): BootBlockFrame[] {
  return [...totals]
    .map(([label, us]) => ({ label, ms: Math.round(us / 1000) }))
    .toSorted((a, b) => b.ms - a.ms)
    .filter((frame) => frame.ms > 0);
}

/**
 * Aggregate self time over one window of a profile, where the window is given
 * as microsecond offsets measured BACKWARDS from the profile's end (0 is the
 * last sample). Backwards because the profile's own clock is V8's, not the wall
 * clock, and its end is the only point the two agree on -- it is the instant of
 * the `Profiler.stop` that produced it.
 *
 * Half-open, `[fromEndUs, toEndUs)`, so two adjacent windows partition the
 * samples between them instead of both claiming the sample on the seam.
 *
 * Exported because this is the half worth testing without an inspector session:
 * given a profile and a window it is a pure function.
 */
export function summariseSampleWindow(profile: CpuProfile, fromEndUs: number, toEndUs: number): BootBlockSummary {
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parentOf = new Map<number, number>();
  for (const node of profile.nodes) {
    for (const child of node.children ?? []) {
      parentOf.set(child, node.id);
    }
  }

  // Resolved once per node id rather than once per sample: a block is hundreds
  // of samples over a handful of distinct stacks, and the walk up is the only
  // per-sample cost in here.
  const nearestApplicationLabel = new Map<number, string | null>();
  const resolveNearest = (leafId: number): string | null => {
    const cached = nearestApplicationLabel.get(leafId);
    if (cached !== undefined) {
      return cached;
    }
    const chain: number[] = [];
    let cursor: number | undefined = leafId;
    let answer: string | null = null;
    const guard = new Set<number>();
    while (cursor !== undefined && !guard.has(cursor)) {
      guard.add(cursor);
      chain.push(cursor);
      const node = byId.get(cursor);
      if (node && isApplicationFrame(node.callFrame)) {
        answer = describeCallFrame(node.callFrame);
        break;
      }
      cursor = parentOf.get(cursor);
    }
    for (const id of chain) {
      nearestApplicationLabel.set(id, answer);
    }
    return answer;
  };

  // The repository frames above a node, nearest first and each once, so a
  // recursive stack charges a frame a single time per sample.
  const ownerChains = new Map<number, string[]>();
  const resolveOwners = (leafId: number): string[] => {
    const cached = ownerChains.get(leafId);
    if (cached) {
      return cached;
    }
    const owners: string[] = [];
    const seen = new Set<string>();
    const guard = new Set<number>();
    let cursor: number | undefined = leafId;
    while (cursor !== undefined && !guard.has(cursor)) {
      guard.add(cursor);
      const node = byId.get(cursor);
      if (node && isRepositoryFrame(node.callFrame)) {
        const label = describeCallFrame(node.callFrame);
        if (!seen.has(label)) {
          seen.add(label);
          owners.push(label);
        }
      }
      cursor = parentOf.get(cursor);
    }
    ownerChains.set(leafId, owners);
    return owners;
  };

  // The self frame and up to CALLER_DEPTH repository frames above it, as one label.
  const callerChains = new Map<number, string | null>();
  const resolveCallers = (leafId: number): string | null => {
    const cached = callerChains.get(leafId);
    if (cached !== undefined) {
      return cached;
    }
    // A caller counts only from a file other than the frame below it: a module's own layers (the accounts store's
    // clone <- resolve <- ensure, all in store.js) would otherwise use up the depth before the loop that called them
    // (review of #699). Still bounded: at most CALLER_DEPTH callers, each from a new file.
    const labels: string[] = [];
    let lastFile = "";
    const guard = new Set<number>();
    let cursor: number | undefined = leafId;
    while (cursor !== undefined && !guard.has(cursor) && labels.length < CALLER_DEPTH + 1) {
      guard.add(cursor);
      const node = byId.get(cursor);
      const frame = node?.callFrame;
      if (frame && (labels.length === 0 ? isApplicationFrame(frame) : isRepositoryFrame(frame))) {
        const file = shortenScriptUrl(frame.url);
        if (labels.length === 0 || file !== lastFile) {
          labels.push(describeCallFrame(frame));
          lastFile = file;
        }
      }
      cursor = parentOf.get(cursor);
    }
    const chain = labels.length > 0 ? labels.join(" <- ") : null;
    callerChains.set(leafId, chain);
    return chain;
  };

  const appTotals = new Map<string, number>();
  const callerTotals = new Map<string, number>();
  const ownerTotals = new Map<string, number>();
  const otherTotals = new Map<string, number>();
  let coveredUs = 0;
  let counted = 0;
  let offsetUs = 0;

  for (let i = samples.length - 1; i >= 0; i -= 1) {
    if (offsetUs >= toEndUs) {
      break;
    }
    const deltaUs = Math.max(0, deltas[i] ?? 0);
    const leafId = samples[i];
    const leafFrame = leafId === undefined ? undefined : byId.get(leafId)?.callFrame;
    // Idle is not a holder. It is skipped rather than bucketed, because over a
    // whole boot window it is the largest bucket by far and it would head every
    // ranking: the first reading of the whole-window line on this box put
    // 16671ms of idle at the top and the answer below it. The offset still
    // advances by its delta, so the windows do not shift.
    if (leafFrame?.functionName === "(idle)") {
      offsetUs += deltaUs;
      continue;
    }
    if (offsetUs >= fromEndUs && leafId !== undefined) {
      coveredUs += deltaUs;
      counted += 1;
      const leaf = byId.get(leafId);
      if (leaf && !isApplicationFrame(leaf.callFrame)) {
        const label = describeCallFrame(leaf.callFrame);
        otherTotals.set(label, (otherTotals.get(label) ?? 0) + deltaUs);
      }
      const applicationLabel = resolveNearest(leafId) ?? "(no application frame on the stack)";
      appTotals.set(applicationLabel, (appTotals.get(applicationLabel) ?? 0) + deltaUs);
      const chain = resolveCallers(leafId);
      if (chain) {
        callerTotals.set(chain, (callerTotals.get(chain) ?? 0) + deltaUs);
      }
      for (const owner of resolveOwners(leafId)) {
        ownerTotals.set(owner, (ownerTotals.get(owner) ?? 0) + deltaUs);
      }
    }
    offsetUs += deltaUs;
  }

  const other = rank(otherTotals);
  return {
    app: rank(appTotals),
    owners: rank(ownerTotals),
    callers: rank(callerTotals),
    other,
    otherMs: other.reduce((sum, frame) => sum + frame.ms, 0),
    coveredMs: Math.round(coveredUs / 1000),
    samples: counted,
  };
}

function joinFrames(frames: readonly BootBlockFrame[], limit: number): string {
  return frames
    .slice(0, limit)
    .map((frame) => `${frame.label} ${frame.ms}ms`)
    .join(", ");
}

/**
 * The lines one recorded block gets, given the profile that covered it and the
 * wall clock at which that profile was stopped.
 *
 * Separate from the inspector plumbing so both the slicing and the wording are
 * testable on a fixture.
 */
export function describeRecordedBlock(profile: CpuProfile, stoppedAtMs: number, block: RecordedBootBlock): string[] {
  const fromEndUs = Math.max(0, (stoppedAtMs - block.endedAtMs) * 1000);
  const summary = summariseSampleWindow(profile, fromEndUs, fromEndUs + block.lagMs * 1000);
  const head =
    `[event-loop] boot cpu block #${block.index}: blocked ${block.lagMs}ms, ended at +${block.endedAtUptimeS}s` +
    (block.openSteps.length > 0 ? `, boot steps open: ${block.openSteps.join(", ")}` : "");
  if (summary.app.length === 0 && summary.other.length === 0) {
    return [`${head} -- no samples: the profile did not cover that window`];
  }
  const covered =
    block.lagMs - summary.coveredMs <= COVERAGE_TOLERANCE_MS ? "" : ` (only ${summary.coveredMs}ms of it sampled)`;
  const named = summary.app.length > 0 ? joinFrames(summary.app, TOP_FRAMES) : joinFrames(summary.other, TOP_FRAMES);
  const lines = [`${head}${covered} -- ${named}`];
  // Owners are worth a line when they add a name: when the heaviest self frame
  // is a dependency or nothing of ours, the owners say which of our functions
  // was on the stack for the longest. When our own frame already heads the
  // self line the owners would repeat it.
  const heaviest = summary.app[0]?.label ?? "";
  const heaviestIsOurs = heaviest.includes(" dist/") || heaviest.includes(" src/");
  if (summary.owners.length > 0 && !heaviestIsOurs) {
    lines.push(
      `[event-loop] boot cpu block #${block.index}: on the stack for the longest, of our own code` +
        ` -- ${joinFrames(summary.owners, TOP_FRAMES)}`,
    );
  }
  if (summary.otherMs > 0) {
    lines.push(
      `[event-loop] boot cpu block #${block.index}: ${summary.otherMs}ms of it inside node internals, the VM or GC` +
        ` -- ${joinFrames(summary.other, TOP_OTHER_FRAMES)}`,
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// The instrument
// ---------------------------------------------------------------------------

/**
 * `session.post` takes a callback, and V8's Profiler domain answers it inline
 * on the calling thread. This captures that answer so a synchronous caller can
 * use it. If a future Node ever answers asynchronously the capture is simply
 * empty, the caller says so, and nothing waits.
 */
function stopProfileSync(session: inspector.Session): CpuProfile | null {
  let captured: CpuProfile | null = null;
  let settled = false;
  session.post("Profiler.stop", ((error: Error | null, result: { profile: CpuProfile }) => {
    if (!error) {
      captured = result?.profile ?? null;
    }
    settled = true;
  }) as never);
  return settled ? captured : null;
}

function post(session: inspector.Session, method: string, params?: Record<string, unknown>): void {
  session.post(method as never, params as never);
}

/**
 * Open the boot window, and arm the profile inside it if the last boot earned
 * one. First call wins for the life of the process: the boot sequence re-enters
 * on every in-process reload (#685), and a second profiler would double the
 * sampling cost while answering the same question.
 *
 * Called from `before-plugins`, not from the CLI entry: see the header. The
 * window itself is free and always opens, so every boot numbers its blocks,
 * names the steps open across them, and leaves a record for the next boot.
 */
export function startBootCpuProfiler(log?: BootCpuLogger): void {
  if (state.armed) {
    return;
  }
  state.armed = true;
  state.windowOpen = true;
  state.log = log ?? null;
  state.armedAtMs = Date.now();
  state.lastBlockAtMs = state.armedAtMs;
  state.blocks = [];
  state.blocksSeen = 0;
  state.maxBlockMs = 0;
  state.previous = readBootCpuRecord();
  // The cap closes the window even in a boot that is not profiled, because the
  // record for the next boot is written when the window closes and a gateway
  // whose loop never goes quiet must still leave one.
  const cap = setTimeout(() => closeBootCpuWindow("hard-cap"), BOOT_CPU_HARD_CAP_MS);
  cap.unref?.();
  state.capTimer = cap;
  const previous = state.previous;
  if (!previous || !shouldArmBootCpuProfiler(previous)) {
    return;
  }
  try {
    const session = new inspector.Session();
    session.connect();
    post(session, "Profiler.enable");
    post(session, "Profiler.setSamplingInterval", { interval: BOOT_CPU_SAMPLING_INTERVAL_US });
    post(session, "Profiler.start");
    state.session = session;
  } catch (error) {
    // A Node built without the inspector, or a host that refuses the session.
    // The instrument is absent; the gateway boots exactly as before.
    state.session = null;
    log?.warn?.(`[event-loop] boot cpu profiler unavailable: ${textFromUnknown(error)}`);
    return;
  }
  // Say why this boot is the expensive one, so the extra seconds in the log are
  // attributable to a decision rather than read as a regression. Info, not
  // warn: nothing is wrong, and the warnings this instrument prints are the
  // ones that name a block.
  const named = previous.attributed ? "and named its own frames; this boot names its own" : "with nothing named";
  log?.info?.(`[event-loop] boot cpu profiler armed: the last boot blocked for ${previous.maxBootBlockMs}ms ${named}`);
}

function recordBlock(lagMs: number): RecordedBootBlock {
  state.blocksSeen += 1;
  const block: RecordedBootBlock = {
    index: state.blocksSeen,
    endedAtMs: Date.now(),
    endedAtUptimeS: Math.round(process.uptime() * 10) / 10,
    lagMs,
    openSteps: openBootStepNames(),
  };
  state.blocks.push(block);
  // Tracked apart from the list, which is bounded and drops its smallest.
  state.maxBlockMs = Math.max(state.maxBlockMs, lagMs);
  if (state.blocks.length > MAX_RECORDED_BOOT_BLOCKS) {
    // Drop the smallest, never the newest: the worst block of the boot is the
    // one the record exists for.
    let smallest = 0;
    for (let i = 1; i < state.blocks.length; i += 1) {
      if ((state.blocks[i]?.lagMs ?? 0) < (state.blocks[smallest]?.lagMs ?? 0)) {
        smallest = i;
      }
    }
    state.blocks.splice(smallest, 1);
  }
  return block;
}

/**
 * Told to the instrument on every lag-monitor tick while the boot window is
 * open.
 *
 * Returns the clause the blocked line should carry: the boot steps that were
 * open at that instant (free to read, and the context the frames need) and the
 * block's number. Where a profile is running the clause promises frames; where
 * none is, it says so and what the last boot's worst block was, so a reader who
 * wants the frames knows the next boot will carry them. Returns "" once the
 * window has closed, which after boot is its whole cost.
 *
 * `blocked` is the monitor's own verdict rather than a threshold re-derived
 * here, so the quiet detector and the log agree by construction and the two
 * modules do not import each other.
 */
export function observeBootLoopLag(lagMs: number, blocked: boolean): string {
  if (!state.windowOpen) {
    return "";
  }
  const now = Date.now();
  if (blocked) {
    state.lastBlockAtMs = now;
  } else if (now - state.lastBlockAtMs >= BOOT_CPU_QUIET_MS) {
    closeBootCpuWindow("loop-quiet");
    return "";
  }
  if (lagMs < BOOT_BLOCK_ATTRIBUTION_MS) {
    return "";
  }
  const block = recordBlock(lagMs);
  const steps = block.openSteps.length > 0 ? `; boot steps open: ${block.openSteps.join(", ")}` : "";
  if (state.session) {
    return `${steps}; boot cpu block #${block.index}, named when the boot window closes`;
  }
  const last = state.previous ? `last boot max block ${state.previous.maxBootBlockMs}ms` : "no record of the last boot";
  return `${steps}; boot cpu block #${block.index}, boot cpu profiler not armed (${last})`;
}

/** Whether the boot window is open (profiled or not). The steady-state profiler waits until it has closed. */
export function isBootCpuWindowOpen(): boolean {
  return state.windowOpen;
}

/** Whether the boot profile is live. One null check; the monitor's fast path. */
export function isBootCpuProfilerRunning(): boolean {
  return state.session !== null;
}

/** The blocks recorded so far, for a test or a caller that wants the record. */
export function recordedBootBlocks(): readonly RecordedBootBlock[] {
  return state.blocks;
}

/**
 * Read the profile once, attribute every block recorded in it, and dispose the
 * session. Answers whether the blocks were named, which is what the next boot
 * reads to decide whether it needs a profile of its own.
 *
 * When no block was recorded the profile is discarded with `Profiler.disable`
 * rather than stopped -- measured at 2.4 ms against 12 ms for a stop on the
 * same profile, and nobody is going to read a profile nothing blocked in. That
 * still counts as attributed: there was nothing to name.
 */
function reportProfiledBlocks(
  session: inspector.Session,
  blocks: readonly RecordedBootBlock[],
  reason: string,
): boolean {
  try {
    if (blocks.length === 0) {
      post(session, "Profiler.disable");
      session.disconnect();
      return true;
    }
    // Read the anchor BEFORE the stop, not after: the stop itself takes tens to
    // hundreds of milliseconds, and the profile's end is the point every
    // block's window is measured back from. Anchoring after the call would
    // shift every window by the cost of the call.
    const stoppedAtMs = Date.now();
    const profile = stopProfileSync(session);
    post(session, "Profiler.disable");
    session.disconnect();
    if (!profile) {
      state.log?.warn?.(`[event-loop] boot cpu attribution unavailable (${blocks.length} block(s), ${reason})`);
      return false;
    }
    const readMs = Date.now() - stoppedAtMs;
    const windowS = Math.round((profile.endTime - profile.startTime) / 100_000) / 10;
    const lines = [
      `[event-loop] boot cpu attribution (${reason}): ${blocks.length} block(s) over ${windowS}s of boot, ` +
        `${(profile.samples ?? []).length} samples read in ${readMs}ms`,
    ];
    for (const block of blocks) {
      lines.push(...describeRecordedBlock(profile, stoppedAtMs, block));
    }
    // The whole boot window on one line. The tenant's question was not only
    // "what was the 9 s block" but "why did the boot maximum grow 4420 -> 6320
    // -> 9073 ms across three releases", and that is answered by what the boot
    // spent its time on rather than by any one block.
    const wholeBoot = summariseSampleWindow(profile, 0, Number.MAX_SAFE_INTEGER);
    lines.push(`[event-loop] boot cpu, whole window -- ${joinFrames(wholeBoot.app, TOP_FRAMES)}`);
    for (const line of lines) {
      state.log?.warn?.(line);
    }
    return true;
  } catch (error) {
    // Disposal and reporting are best effort: neither gets to take a boot down.
    state.log?.warn?.(`[event-loop] boot cpu attribution failed: ${textFromUnknown(error)}`);
    return false;
  }
}

/**
 * Close the boot window, and leave the record the next boot reads.
 *
 * The record is written in EVERY boot, profiled or not: a boot that blocked
 * badly is exactly the boot that has to buy the next one a profile, and a boot
 * whose window closed without a bad block is what stops the one after it
 * paying. `attributed` says whether this boot's profiler named its blocks; the
 * next boot's decision reads the worst block alone.
 */
export function closeBootCpuWindow(reason: string): void {
  if (!state.windowOpen) {
    return;
  }
  state.windowOpen = false;
  if (state.capTimer) {
    clearTimeout(state.capTimer);
    state.capTimer = null;
  }
  const session = state.session;
  state.session = null;
  const blocks = state.blocks;
  state.blocks = [];
  const attributed = session ? reportProfiledBlocks(session, blocks, reason) : false;
  writeBootCpuRecord({
    bootAt: new Date().toISOString(),
    maxBootBlockMs: state.maxBlockMs,
    attributed,
  });
}

/**
 * Disarm and forget, so one suite can run several boot windows. Tests only:
 * the real instrument arms once per process by design.
 */
export function resetBootCpuProfilerForTests(): void {
  const session = state.session;
  state.session = null;
  if (state.capTimer) {
    clearTimeout(state.capTimer);
    state.capTimer = null;
  }
  try {
    if (session) {
      post(session, "Profiler.disable");
      session.disconnect();
    }
  } catch {
    // Nothing to do: the session is being thrown away either way.
  }
  state.armed = false;
  state.windowOpen = false;
  state.maxBlockMs = 0;
  state.previous = null;
  state.blocks = [];
  state.blocksSeen = 0;
  state.log = null;
}

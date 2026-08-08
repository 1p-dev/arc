import * as fs from "node:fs";
import type { GatewayMemory } from "./resource-monitor.js";

/**
 * Off-heap attribution for the gateway's own process.
 *
 * `GatewayMemory` says how much memory sits outside the JS heap; this says
 * where. The distinction decides the whole response: a large live JS heap is a
 * retained-object problem a heap snapshot can name, whereas a large `brk` arena
 * is allocator high-water that no snapshot will show, no GC will release, and
 * no amount of shedding agent work will recover.
 *
 * Linux only. Every other platform returns null rather than guessing.
 */
export interface NativeMemoryBreakdown {
  /**
   * The `[heap]` mapping: glibc's main arena, grown via `brk`. glibc can only
   * return this to the OS by trimming from the top, so one long-lived
   * allocation near the top pins everything beneath it however much of the
   * region is free internally. Null when the mapping is absent.
   */
  mainArenaBytes: number | null;
  /** Largest single anonymous mapping, whichever kind it is. */
  largestAnonBytes: number;
  /** Resident total across anonymous mappings. */
  totalAnonBytes: number;
  /** Anonymous mappings at or above 32 MiB resident. */
  largeAnonRegions: number;
}

const MIB = 1024 * 1024;
const LARGE_REGION_BYTES = 32 * MIB;

/** A mapping line: `<start>-<end> <perms> <offset> <dev> <inode>  [path]`. */
const MAPPING_LINE = /^[0-9a-f]+-[0-9a-f]+ \S+ \S+ \S+ \s*\d+\s*(.*)$/;

/**
 * File-backed mappings are page cache the kernel can reclaim under pressure and
 * are not what we are attributing. Anonymous means no path at all, or one of
 * the kernel's pseudo-paths for anonymous memory.
 */
function isAnonymousMapping(pathField: string): boolean {
  const path = pathField.trim();
  return path === "" || path === "[heap]" || path === "[stack]" || path.startsWith("[anon");
}

export function parseSmapsForNativeMemory(smaps: string): NativeMemoryBreakdown {
  let mainArenaBytes: number | null = null;
  let largestAnonBytes = 0;
  let totalAnonBytes = 0;
  let largeAnonRegions = 0;

  let currentPath: string | null = null;
  for (const line of smaps.split("\n")) {
    const mapping = MAPPING_LINE.exec(line);
    if (mapping) {
      currentPath = mapping[1] ?? "";
      continue;
    }
    if (currentPath === null || !line.startsWith("Rss:")) {
      continue;
    }
    // `Rss:   963676 kB` -- resident, not the mapping's reserved size. A large
    // reservation that was never touched costs nothing and must not be counted.
    const kb = Number.parseInt(line.slice(4).trim(), 10);
    if (!Number.isFinite(kb) || kb <= 0) {
      continue;
    }
    const bytes = kb * 1024;
    if (currentPath.trim() === "[heap]") {
      mainArenaBytes = (mainArenaBytes ?? 0) + bytes;
    }
    if (!isAnonymousMapping(currentPath)) {
      continue;
    }
    totalAnonBytes += bytes;
    if (bytes > largestAnonBytes) {
      largestAnonBytes = bytes;
    }
    if (bytes >= LARGE_REGION_BYTES) {
      largeAnonRegions += 1;
    }
  }

  return { mainArenaBytes, largestAnonBytes, totalAnonBytes, largeAnonRegions };
}

export function readNativeMemoryBreakdown(
  pid: number | "self" = "self",
): NativeMemoryBreakdown | null {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    return parseSmapsForNativeMemory(fs.readFileSync(`/proc/${pid}/smaps`, "utf8"));
  } catch {
    // Unreadable smaps (permissions, hardened container) is unknown, not zero.
    return null;
  }
}

export type MemoryVerdict = "healthy" | "js-heap" | "native-arena" | "native-other" | "unknown";

export interface MemoryDiagnosis {
  verdict: MemoryVerdict;
  /** What the numbers say, in one sentence. */
  headline: string;
  /** The next thing worth doing, given the verdict. */
  nextStep: string;
  /**
   * Whether shedding agent work can actually recover this. False means the
   * gateway itself holds the memory, and cancelling jobs or killing processes
   * will cost work without freeing anything.
   */
  shedableByAgent: boolean;
}

/**
 * Turn the raw split into the decision an agent under pressure actually needs.
 * Encodes what a live OOM crash-loop investigation established: a gateway at
 * 1,402 MB RSS with a 223 MB live heap and a 941 MB `[heap]` arena is not
 * retention a snapshot can find, and not something shedding load will fix.
 */
export function diagnoseGatewayMemory(params: {
  gateway: GatewayMemory;
  native?: NativeMemoryBreakdown | null;
  containerLimitBytes?: number | null;
}): MemoryDiagnosis {
  const { gateway, native } = params;
  const rss = gateway.rssBytes;
  // Boot allocates transiently and heavily, so an early reading can look like a
  // leak while being high-water that settles. Measured on a dev host: 1,710 MiB
  // seventy-five seconds after a restart, 946 MiB once settled. Escalating on
  // that is a false alarm, so a young process gets the caveat rather than a
  // softened verdict, which would hide a genuinely fast leak.
  const young = gateway.uptimeSeconds > 0 && gateway.uptimeSeconds < 600;
  const bootCaveat = young
    ? ` This process has only been up ${Math.round(gateway.uptimeSeconds / 60)} minute(s), so some` +
      " of this may be boot high-water that settles. Re-check once it has been up longer before escalating."
    : "";
  if (rss <= 0) {
    return {
      verdict: "unknown",
      headline: "No resident-memory reading is available for the gateway process.",
      nextStep: "Treat gateway memory as unknown rather than healthy.",
      shedableByAgent: false,
    };
  }

  const offHeap = Math.max(0, rss - gateway.heapTotalBytes - gateway.externalBytes);
  const liveShare = gateway.heapUsedBytes / rss;
  const limit = params.containerLimitBytes ?? null;
  const shareOfLimit = limit && limit > 0 ? rss / limit : null;
  // A quarter of the envelope. The documented healthy steady state is nearer a
  // seventh, and a confirmed leaking instance sat at 0.34, so this must stay
  // well below that: calling a third of the container "a normal share" is how a
  // leak gets waved through.
  if (shareOfLimit !== null && shareOfLimit < 0.25) {
    return {
      verdict: "healthy",
      headline: `The gateway holds ${mib(rss)} MiB, a normal share of the instance.`,
      nextStep: "No gateway-side action needed; look at other processes if memory is tight.",
      shedableByAgent: true,
    };
  }

  if (liveShare >= 0.6) {
    // Near V8's ceiling the heap is sized rather than leaking, and a snapshot
    // of a heap doing exactly what it was configured to do wastes the window.
    const nearCeiling =
      gateway.heapLimitBytes > 0 && rss / gateway.heapLimitBytes >= 0.85
        ? " Resident memory is also close to V8's heap ceiling, so check heap sizing before " +
          "treating this as a leak."
        : "";
    return {
      verdict: "js-heap",
      headline:
        `The gateway holds ${mib(rss)} MiB and ${mib(gateway.heapUsedBytes)} MiB of that is live ` +
        "JS objects, so this is genuine retention.",
      nextStep:
        "Capture debug.heapsnapshot and attribute the retainer offline. Report it; shedding " +
        "agent work will not release retained objects." +
        nearCeiling +
        bootCaveat,
      shedableByAgent: false,
    };
  }

  const arena = native?.mainArenaBytes ?? null;
  const arenaDominates = arena !== null && arena > offHeap * 0.5;
  if (arenaDominates) {
    return {
      verdict: "native-arena",
      headline:
        `The gateway holds ${mib(rss)} MiB with only ${mib(gateway.heapUsedBytes)} MiB of live JS; ` +
        `${mib(arena)} MiB sits in the glibc main arena.`,
      nextStep:
        "Do not take a heap snapshot and do not shed agent work: neither can reach this. The " +
        "arena is only released when the process is replaced, and on a hosted instance an " +
        "in-product gateway restart does not replace the process. Report it and escalate for a " +
        "full instance restart." +
        bootCaveat,
      shedableByAgent: false,
    };
  }

  return {
    verdict: "native-other",
    headline:
      `The gateway holds ${mib(rss)} MiB with only ${mib(gateway.heapUsedBytes)} MiB of live JS, ` +
      `so ${mib(offHeap)} MiB is native, buffers or code rather than the JS heap.`,
    nextStep:
      "A JS heap snapshot will not show this. Report the split and escalate rather than shedding " +
      "agent work, which cannot reach the gateway's own memory." +
      bootCaveat,
    shedableByAgent: false,
  };
}

function mib(bytes: number): number {
  return Math.round(bytes / MIB);
}

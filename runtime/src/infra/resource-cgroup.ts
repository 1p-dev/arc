/**
 * Container-envelope readers for the resource monitor (#138).
 *
 * Reads the cgroup (v2 preferred, v1 fallback) that this process lives in,
 * plus per-process RSS from /proc, so the monitor can report the container's
 * real memory envelope rather than host totals. On non-Linux hosts (dev on
 * mac/Windows) everything degrades to a process-level pseudo-envelope so the
 * feature stays exercisable end to end.
 *
 * All roots are injectable for tests (fixture directories stand in for
 * /sys/fs/cgroup and /proc). Every reader fails soft: unreadable files
 * return null rather than throwing.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_COMMAND_NAME } from "../canon/cli-launcher.js";

export type CgroupMode = "v2" | "v1" | "none";

export interface ContainerMemory {
  /** Bytes charged to the cgroup (memory.current / usage_in_bytes). */
  currentBytes: number;
  /**
   * current minus ALL file cache (v2 `file`, v1 `total_cache`) and, on v2,
   * minus reclaimable kernel slab (`slab_reclaimable`): anon plus the kernel
   * memory that cannot be reclaimed, the usage the kernel actually OOMs
   * against. The kernel demotes and reclaims active file pages just like
   * inactive ones before it OOMs, so subtracting only inactive_file
   * (kubectl-top working-set semantics) let ordinary file I/O ratchet this
   * figure upward on healthy instances and fire phantom "out of memory"
   * alerts (#185). Reclaimable slab is the same case one cache over: dentry
   * and inode caches from walking /data, freed under pressure like page cache.
   * On one idle 4 GiB tenant it was 1229 MiB of a 2816 MiB figure, so exec
   * admission refused a 250 MiB script on an instance using 39% (#99).
   */
  workingSetBytes: number;
  /** Limit in bytes; null when unlimited ("max") or unknown. */
  limitBytes: number | null;
  /** Anonymous memory from memory.stat; null when the stat is unreadable. */
  anonBytes: number | null;
  /** Reclaimable file cache from memory.stat; null when unreadable. */
  fileBytes: number | null;
  /**
   * Reclaimable kernel slab (v2 `slab_reclaimable`: dentry and inode caches)
   * from memory.stat; null when unreadable, and always null on v1, which does
   * not publish it.
   */
  slabReclaimableBytes: number | null;
  /**
   * The kernel's own high-water mark for this cgroup (v2 `memory.peak`, v1
   * `memory.max_usage_in_bytes`); null when the kernel does not publish it
   * (memory.peak needs 5.19+).
   *
   * Read because `currentBytes` alone cannot answer the question #490 asks of
   * it. Our sampler is a self-rescheduling main-loop timer, so a spike between
   * two ticks is invisible to it -- and the event loop stalls hardest during
   * exactly the runaway climb that matters, widening the gap when resolution
   * is most needed. The kernel is watching continuously and for free.
   */
  peakBytes: number | null;
  /**
   * Kills the kernel has performed in this cgroup (v2 `memory.events`
   * oom_kill, v1 `memory.oom_control`); null when unpublished.
   *
   * Definitive rather than inferred: a non-zero count is the kernel stating
   * that it killed something here, with no threshold, sample or heuristic in
   * between. Note it counts kills of any process in the cgroup, so a killed
   * CHILD raises it without the runtime itself having died.
   */
  oomKillCount: number | null;
}

/**
 * What the machine around this cgroup can actually give it: the node's own
 * memory as /proc/meminfo reports it, plus the request the kernel was told to
 * protect. A container limit is a promise the node has to keep, and on a node
 * whose allocatable memory is smaller than the limit it cannot -- the kubelet
 * evicts first. Every field is null when unreadable; nothing here is inferred.
 */
export interface MemoryEnvelope {
  /** /proc/meminfo MemTotal. Equal to the cgroup limit under lxcfs. */
  nodeTotalBytes: number | null;
  /** /proc/meminfo MemAvailable: what the node could still hand out. */
  nodeAvailableBytes: number | null;
  /**
   * The memory the kernel was told to protect for this cgroup (v2
   * `memory.min`/`memory.low`, v1 soft limit). Where a platform sets it, it
   * is that platform's request; where it does not, this is null and no
   * request is claimed. Reported, never used as a divisor.
   */
  requestBytes: number | null;
}

/** PSI memory stall averages from <cgroup>/memory.pressure (v2 only). */
export interface MemoryPsi {
  /** "some" avg10: % of the last 10s at least one task stalled on memory. */
  someAvg10: number;
  /** "full" avg10: % of the last 10s ALL non-idle tasks stalled at once. */
  fullAvg10: number;
}

export interface ContainerCpu {
  /** Cumulative cgroup CPU time in usec (caller computes deltas). */
  usageUsec: number;
  /** Cumulative throttled time in usec; 0 when the controller lacks it. */
  throttledUsec: number;
  /** Effective CPU allowance (e.g. 1.5 CPUs); null when unlimited/unknown. */
  cpuLimit: number | null;
}

export interface ContainerProcess {
  pid: number;
  ppid: number | null;
  name: string;
  rssBytes: number;
}

export interface CgroupReaderOptions {
  /** Override for /sys/fs/cgroup (tests). */
  cgroupRoot?: string;
  /** Override for /proc (tests). */
  procRoot?: string;
  /** Force a mode instead of detecting (tests). */
  forceMode?: CgroupMode;
}

const PROC_WALK_CAP = 512;

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readNumber(file: string): number | null {
  const raw = readText(file);
  if (raw === null) {
    return null;
  }
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(value) ? value : null;
}

function parseStatFile(raw: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of raw.split("\n")) {
    const space = line.indexOf(" ");
    if (space <= 0) {
      continue;
    }
    const value = Number.parseInt(line.slice(space + 1), 10);
    if (Number.isFinite(value)) {
      out.set(line.slice(0, space), value);
    }
  }
  return out;
}

/** memory.limit_in_bytes on v1 reports a near-2^63 sentinel when unlimited. */
const V1_UNLIMITED_FLOOR = 2 ** 60;

/** One `Key:  <n> kB` line out of /proc/meminfo, in bytes. */
function meminfoBytes(raw: string | null, key: string): number | null {
  if (raw === null) {
    return null;
  }
  const match = new RegExp(`^${key}:\\s+(\\d+)\\s*kB$`, "m").exec(raw);
  if (!match) {
    return null;
  }
  const kb = Number.parseInt(match[1], 10);
  return Number.isFinite(kb) ? kb * 1024 : null;
}

export class CgroupReader {
  private readonly cgroupRoot: string;
  private readonly procRoot: string;
  private readonly mode: CgroupMode;
  /** Resolved directory holding this process's cgroup files (v2 only). */
  private readonly v2Dir: string | null;

  constructor(options: CgroupReaderOptions = {}) {
    this.cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";
    this.procRoot = options.procRoot ?? "/proc";
    this.mode = options.forceMode ?? this.detect();
    this.v2Dir = this.mode === "v2" ? this.resolveV2Dir() : null;
  }

  get cgroupMode(): CgroupMode {
    return this.mode;
  }

  private detect(): CgroupMode {
    if (process.platform !== "linux" && !fs.existsSync(this.cgroupRoot)) {
      return "none";
    }
    if (fs.existsSync(path.join(this.cgroupRoot, "cgroup.controllers"))) {
      return "v2";
    }
    if (fs.existsSync(path.join(this.cgroupRoot, "memory"))) {
      return "v1";
    }
    return "none";
  }

  /**
   * Inside a container the cgroup namespace mounts our own cgroup at the
   * root; on a bare host the process lives in a subtree named by
   * /proc/self/cgroup. Prefer the subtree when it carries memory files so
   * a host-run runtime measures itself, not the whole machine.
   */
  private resolveV2Dir(): string {
    const selfCgroup = readText(path.join(this.procRoot, "self", "cgroup"));
    if (selfCgroup) {
      const line = selfCgroup.split("\n").find((l) => l.startsWith("0::"));
      const rel = line?.slice(3).trim();
      if (rel && rel !== "/") {
        const dir = path.join(this.cgroupRoot, rel);
        if (fs.existsSync(path.join(dir, "memory.current"))) {
          return dir;
        }
      }
    }
    return this.cgroupRoot;
  }

  readMemory(): ContainerMemory | null {
    if (this.mode === "v2" && this.v2Dir) {
      const current = readNumber(path.join(this.v2Dir, "memory.current"));
      if (current === null) {
        return null;
      }
      const maxRaw = readText(path.join(this.v2Dir, "memory.max"));
      const limitBytes = maxRaw === null || maxRaw.trim() === "max" ? null : Number.parseInt(maxRaw.trim(), 10) || null;
      const statRaw = readText(path.join(this.v2Dir, "memory.stat"));
      const stat = statRaw ? parseStatFile(statRaw) : null;
      const fileBytes = stat?.get("file") ?? null;
      const slabReclaimableBytes = stat?.get("slab_reclaimable") ?? null;
      const eventsRaw = readText(path.join(this.v2Dir, "memory.events"));
      const events = eventsRaw ? parseStatFile(eventsRaw) : null;
      return {
        currentBytes: current,
        workingSetBytes: Math.max(0, current - (fileBytes ?? 0) - (slabReclaimableBytes ?? 0)),
        limitBytes,
        anonBytes: stat?.get("anon") ?? null,
        fileBytes,
        slabReclaimableBytes,
        peakBytes: readNumber(path.join(this.v2Dir, "memory.peak")),
        // `?? null` and not `?? 0`: an absent file means the kernel did not
        // say, which must never be recorded as "never killed".
        oomKillCount: events?.get("oom_kill") ?? null,
      };
    }
    if (this.mode === "v1") {
      const base = path.join(this.cgroupRoot, "memory");
      const current = readNumber(path.join(base, "memory.usage_in_bytes"));
      if (current === null) {
        return null;
      }
      const limitRaw = readNumber(path.join(base, "memory.limit_in_bytes"));
      const limitBytes = limitRaw !== null && limitRaw < V1_UNLIMITED_FLOOR ? limitRaw : null;
      const statRaw = readText(path.join(base, "memory.stat"));
      const stat = statRaw ? parseStatFile(statRaw) : null;
      const fileBytes = stat?.get("total_cache") ?? null;
      return {
        currentBytes: current,
        workingSetBytes: Math.max(0, current - (fileBytes ?? 0)),
        limitBytes,
        anonBytes: stat?.get("total_rss") ?? null,
        fileBytes,
        slabReclaimableBytes: null,
        peakBytes: readNumber(path.join(base, "memory.max_usage_in_bytes")),
        // v1 publishes the counter inside memory.oom_control, same key/value
        // shape; older kernels omit the key entirely, hence null not 0.
        oomKillCount: (() => {
          const raw = readText(path.join(base, "memory.oom_control"));
          return raw ? (parseStatFile(raw).get("oom_kill") ?? null) : null;
        })(),
      };
    }
    return null;
  }

  /**
   * PSI memory stall averages (v2 only): the kernel's own "is reclaim
   * actually hurting" signal. The pressure tracker uses it to corroborate
   * the one real case the byte metric deliberately no longer sees — a hot
   * file working set larger than the envelope that refault-grinds while
   * anon stays low (#185). Fail-soft: null when the file is absent (v1,
   * non-Linux, PSI compiled out) or unparseable.
   */
  readMemoryPressure(): MemoryPsi | null {
    if (this.mode !== "v2" || !this.v2Dir) {
      return null;
    }
    const raw = readText(path.join(this.v2Dir, "memory.pressure"));
    if (raw === null) {
      return null;
    }
    let someAvg10: number | null = null;
    // Some kernels omit the "full" line; its absence is not a stall.
    let fullAvg10 = 0;
    for (const line of raw.split("\n")) {
      const match = /^(some|full)\s+avg10=(\d+(?:\.\d+)?)/.exec(line);
      if (!match) {
        continue;
      }
      const value = Number.parseFloat(match[2]);
      if (!Number.isFinite(value)) {
        continue;
      }
      if (match[1] === "some") {
        someAvg10 = value;
      } else {
        fullAvg10 = value;
      }
    }
    return someAvg10 === null ? null : { someAvg10, fullAvg10 };
  }

  /**
   * The node's memory and this cgroup's protected floor. Fail-soft in every
   * direction: an unreadable file is null, never a guess, and the ceiling
   * resolver treats null as "no node bound" rather than as a small node.
   */
  readMemoryEnvelope(): MemoryEnvelope {
    const meminfo = readText(path.join(this.procRoot, "meminfo"));
    return {
      nodeTotalBytes: meminfoBytes(meminfo, "MemTotal"),
      nodeAvailableBytes: meminfoBytes(meminfo, "MemAvailable"),
      requestBytes: this.readMemoryRequest(),
    };
  }

  private readMemoryRequest(): number | null {
    if (this.mode === "v2" && this.v2Dir) {
      // memory.min is a hard guarantee and memory.low a best-effort one; a
      // platform that expresses a request sets one or the other, so take the
      // larger of the two it actually set.
      const min = readNumber(path.join(this.v2Dir, "memory.min"));
      const low = readNumber(path.join(this.v2Dir, "memory.low"));
      const request = Math.max(min ?? 0, low ?? 0);
      return request > 0 ? request : null;
    }
    if (this.mode === "v1") {
      const soft = readNumber(path.join(this.cgroupRoot, "memory", "memory.soft_limit_in_bytes"));
      return soft !== null && soft > 0 && soft < V1_UNLIMITED_FLOOR ? soft : null;
    }
    return null;
  }

  readCpu(): ContainerCpu | null {
    if (this.mode === "v2" && this.v2Dir) {
      const statRaw = readText(path.join(this.v2Dir, "cpu.stat"));
      if (statRaw === null) {
        return null;
      }
      const stat = parseStatFile(statRaw);
      const usageUsec = stat.get("usage_usec");
      if (usageUsec === undefined) {
        return null;
      }
      let cpuLimit: number | null = null;
      const maxRaw = readText(path.join(this.v2Dir, "cpu.max"));
      if (maxRaw) {
        const [quota, period] = maxRaw.trim().split(/\s+/);
        if (quota !== "max") {
          const q = Number.parseInt(quota, 10);
          const p = Number.parseInt(period ?? "100000", 10);
          if (q > 0 && p > 0) {
            cpuLimit = q / p;
          }
        }
      }
      return { usageUsec, throttledUsec: stat.get("throttled_usec") ?? 0, cpuLimit };
    }
    if (this.mode === "v1") {
      const usageNs = readNumber(path.join(this.cgroupRoot, "cpuacct", "cpuacct.usage"));
      if (usageNs === null) {
        return null;
      }
      const statRaw = readText(path.join(this.cgroupRoot, "cpu", "cpu.stat"));
      const throttledNs = statRaw ? (parseStatFile(statRaw).get("throttled_time") ?? 0) : 0;
      let cpuLimit: number | null = null;
      const quota = readNumber(path.join(this.cgroupRoot, "cpu", "cpu.cfs_quota_us"));
      const period = readNumber(path.join(this.cgroupRoot, "cpu", "cpu.cfs_period_us"));
      if (quota !== null && quota > 0 && period !== null && period > 0) {
        cpuLimit = quota / period;
      }
      return {
        usageUsec: Math.floor(usageNs / 1000),
        throttledUsec: Math.floor(throttledNs / 1000),
        cpuLimit,
      };
    }
    return null;
  }

  /**
   * Every process in the container, largest RSS first. Uses cgroup.procs on
   * v2 (complete container view, exactly what OOM forensics needs) and a
   * /proc walk as fallback. Capped to keep the sampler cheap.
   */
  listProcesses(limit = 10): ContainerProcess[] {
    const pids = this.listPids();
    const out: ContainerProcess[] = [];
    for (const pid of pids.slice(0, PROC_WALK_CAP)) {
      const proc = this.readProcess(pid);
      if (proc) {
        out.push(proc);
      }
    }
    out.sort((a, b) => b.rssBytes - a.rssBytes);
    return out.slice(0, limit);
  }

  private listPids(): number[] {
    if (this.mode === "v2" && this.v2Dir) {
      const raw = readText(path.join(this.v2Dir, "cgroup.procs"));
      if (raw !== null) {
        return raw
          .split("\n")
          .map((l) => Number.parseInt(l, 10))
          .filter((n) => Number.isFinite(n) && n > 0);
      }
    }
    if (this.mode !== "none") {
      try {
        return fs
          .readdirSync(this.procRoot)
          .filter((name) => /^\d+$/.test(name))
          .map((name) => Number.parseInt(name, 10));
      } catch {
        return [process.pid];
      }
    }
    return [process.pid];
  }

  private readProcess(pid: number): ContainerProcess | null {
    if (this.mode === "none") {
      if (pid !== process.pid) {
        return null;
      }
      return {
        pid,
        ppid: null,
        name: `${CLI_COMMAND_NAME}-gateway`,
        rssBytes: process.memoryUsage().rss,
      };
    }
    const raw = readText(path.join(this.procRoot, String(pid), "status"));
    if (raw === null) {
      return null;
    }
    let name = "";
    let ppid: number | null = null;
    let rssKb = 0;
    for (const line of raw.split("\n")) {
      if (line.startsWith("Name:")) {
        name = line.slice(5).trim();
      } else if (line.startsWith("PPid:")) {
        ppid = Number.parseInt(line.slice(5).trim(), 10) || null;
      } else if (line.startsWith("VmRSS:")) {
        rssKb = Number.parseInt(line.slice(6).trim(), 10) || 0;
      }
    }
    if (!name) {
      return null;
    }
    return { pid, ppid, name, rssBytes: rssKb * 1024 };
  }

  /**
   * Dev fallback envelope for hosts without cgroups: the runtime process RSS
   * against total system memory, so thresholds and the UI remain exercisable.
   */
  static devFallbackMemory(): ContainerMemory {
    const rss = process.memoryUsage().rss;
    return {
      currentBytes: rss,
      workingSetBytes: rss,
      limitBytes: os.totalmem(),
      anonBytes: null,
      fileBytes: null,
      slabReclaimableBytes: null,
      // No cgroup, so no kernel high-water mark and no kill counter. Null,
      // never 0: this host cannot answer, which is not the same as answering
      // "never grew" and "never killed" -- and the safe-mode classifier
      // already refuses to treat a non-cgroup marker as OOM evidence.
      peakBytes: null,
      oomKillCount: null,
    };
  }
}

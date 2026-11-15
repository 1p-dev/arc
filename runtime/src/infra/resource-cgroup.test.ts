import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CgroupReader } from "./resource-cgroup.js";

let root: string;

function write(rel: string, content: string) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "resource-cgroup-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function v2Fixture() {
  write("cgroup/cgroup.controllers", "cpuset cpu io memory pids\n");
  write("cgroup/memory.current", "1073741824\n");
  write("cgroup/memory.max", "4294967296\n");
  write("cgroup/memory.stat", "anon 805306368\nfile 268435456\ninactive_file 134217728\n");
  write("cgroup/cpu.stat", "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\nthrottled_usec 250000\n");
  write("cgroup/cpu.max", "200000 100000\n");
  write("cgroup/cgroup.procs", "1\n42\n");
  write("proc/self/cgroup", "0::/\n");
  write("proc/1/status", "Name:\tgateway\nPPid:\t0\nVmRSS:\t262144 kB\n");
  write("proc/42/status", "Name:\tpython3\nPPid:\t1\nVmRSS:\t786432 kB\n");
  return new CgroupReader({
    cgroupRoot: path.join(root, "cgroup"),
    procRoot: path.join(root, "proc"),
  });
}

describe("CgroupReader v2", () => {
  it("detects v2 and reads the memory envelope with working set", () => {
    const reader = v2Fixture();
    expect(reader.cgroupMode).toBe("v2");
    const mem = reader.readMemory();
    expect(mem).not.toBeNull();
    expect(mem?.currentBytes).toBe(1073741824);
    expect(mem?.limitBytes).toBe(4294967296);
    // working set = current - ALL file cache (active pages are just as
    // reclaimable as inactive ones — #185), with the breakdown exposed.
    expect(mem?.workingSetBytes).toBe(1073741824 - 268435456);
    expect(mem?.anonBytes).toBe(805306368);
    expect(mem?.fileBytes).toBe(268435456);
  });

  it("does not count active file cache as pressure (#185 tenant regression)", () => {
    const MIB = 1024 ** 2;
    const reader = v2Fixture();
    // The evidence tenant: anon 982 + shmem 18 unreclaimable, 1210 MiB of
    // file LRU pages (file = LRU + shmem = 1228). The old inactive_file-only
    // subtraction reported 60% here and ~78% live; the truth is 31%.
    write("cgroup/memory.current", `${2508 * MIB}\n`);
    write("cgroup/memory.max", `${4096 * MIB}\n`);
    write(
      "cgroup/memory.stat",
      `anon ${982 * MIB}\nfile ${1228 * MIB}\nshmem ${18 * MIB}\n` +
        `active_file ${1156 * MIB}\ninactive_file ${54 * MIB}\n`,
    );
    const mem = reader.readMemory();
    expect(mem?.workingSetBytes).toBe(1280 * MIB); // 31% of the limit, not 78%
    expect((mem?.workingSetBytes ?? 0) / (mem?.limitBytes ?? 1)).toBeCloseTo(0.3125, 4);
    expect(mem?.anonBytes).toBe(982 * MIB);
    expect(mem?.fileBytes).toBe(1228 * MIB);
  });

  it("does not count reclaimable kernel slab as pressure (#99 tenant regression)", () => {
    const MIB = 1024 ** 2;
    const reader = v2Fixture();
    // The evidence tenant, idle on a 4 GiB limit: 1419 MiB anon, 1175 MiB of
    // page cache and 1229 MiB of dentry and inode slab from walking /data.
    // Subtracting page cache alone read 2816 MiB (69%), which left exec
    // admission 256 MiB and refused a 250 MiB script. The kernel was
    // reclaiming that slab at the limit with PSI at zero: it is not usage.
    write("cgroup/memory.current", `${3992 * MIB}\n`);
    write("cgroup/memory.max", `${4096 * MIB}\n`);
    write(
      "cgroup/memory.stat",
      `anon ${1419 * MIB}\nfile ${1175 * MIB}\nkernel ${1273 * MIB}\n` +
        `slab_reclaimable ${1229 * MIB}\nslab_unreclaimable ${7 * MIB}\n` +
        `active_file ${1090 * MIB}\ninactive_file ${85 * MIB}\n`,
    );
    const mem = reader.readMemory();
    expect(mem?.workingSetBytes).toBe(1588 * MIB); // 39% of the limit, not 69%
    expect(mem?.slabReclaimableBytes).toBe(1229 * MIB);
    expect(mem?.fileBytes).toBe(1175 * MIB);
    expect(mem?.anonBytes).toBe(1419 * MIB);
  });

  it("leaves reclaimable slab null and the working set unchanged when memory.stat omits it", () => {
    const mem = v2Fixture().readMemory();
    expect(mem?.slabReclaimableBytes).toBeNull();
    expect(mem?.workingSetBytes).toBe(1073741824 - 268435456);
  });

  /**
   * #490. Both markers preceding an unexplained restart read healthy (0.493,
   * 0.268), and nothing retained could say whether those were the whole story
   * or merely the last completed 10 s sample before a spike. The kernel knows
   * exactly, continuously, and without depending on our sampler landing:
   * memory.peak is the lifetime high-water mark and memory.events oom_kill
   * counts kills in this cgroup. Read them, so the next restart is
   * attributable instead of "unknown".
   */
  it("reads the kernel's exact peak and oom_kill counter, which no sample can miss", () => {
    const MIB = 1024 ** 2;
    const reader = v2Fixture();
    write("cgroup/memory.current", `${2020 * MIB}\n`);
    write("cgroup/memory.max", `${4096 * MIB}\n`);
    // The shape of the defect: current sits at a healthy 0.493 while the
    // kernel records a peak of 0.96 and a kill that already happened.
    write("cgroup/memory.peak", `${3932 * MIB}\n`);
    write("cgroup/memory.events", "low 0\nhigh 12\nmax 340\noom 3\noom_kill 1\n");
    const mem = reader.readMemory();
    expect(mem?.currentBytes).toBe(2020 * MIB);
    expect(mem?.peakBytes).toBe(3932 * MIB);
    expect(mem?.oomKillCount).toBe(1);
  });

  it("leaves peak and oom_kill null when the kernel does not publish them", () => {
    const reader = v2Fixture();
    // memory.peak needs kernel 5.19+; absence must not be read as zero, which
    // would assert "never grew" and "never killed" on the strength of a
    // missing file.
    const mem = reader.readMemory();
    expect(mem?.peakBytes).toBeNull();
    expect(mem?.oomKillCount).toBeNull();
  });

  it("fails soft to current when memory.stat is missing or lacks the file key", () => {
    const reader = v2Fixture();
    write("cgroup/memory.stat", "anon 805306368\ninactive_file 134217728\n");
    let mem = reader.readMemory();
    expect(mem?.workingSetBytes).toBe(1073741824);
    expect(mem?.fileBytes).toBeNull();
    fs.rmSync(path.join(root, "cgroup/memory.stat"));
    mem = reader.readMemory();
    expect(mem?.workingSetBytes).toBe(1073741824);
    expect(mem?.anonBytes).toBeNull();
    expect(mem?.fileBytes).toBeNull();
  });

  it("reads PSI memory stall averages", () => {
    const reader = v2Fixture();
    write(
      "cgroup/memory.pressure",
      "some avg10=12.34 avg60=8.00 avg300=2.00 total=123456\nfull avg10=5.67 avg60=3.00 avg300=1.00 total=65432\n",
    );
    expect(reader.readMemoryPressure()).toEqual({ someAvg10: 12.34, fullAvg10: 5.67 });
  });

  it("fails soft to null PSI when the file is absent, malformed, or missing full", () => {
    const reader = v2Fixture();
    expect(reader.readMemoryPressure()).toBeNull();
    write("cgroup/memory.pressure", "not a psi file\n");
    expect(reader.readMemoryPressure()).toBeNull();
    write("cgroup/memory.pressure", "some avg10=3.00 avg60=1.00 avg300=0.00 total=42\n");
    expect(reader.readMemoryPressure()).toEqual({ someAvg10: 3, fullAvg10: 0 });
  });

  it("treats memory.max 'max' as unlimited", () => {
    const reader = v2Fixture();
    write("cgroup/memory.max", "max\n");
    expect(reader.readMemory()?.limitBytes).toBeNull();
  });

  it("reads cpu usage, throttling and quota", () => {
    const reader = v2Fixture();
    const cpu = reader.readCpu();
    expect(cpu?.usageUsec).toBe(5000000);
    expect(cpu?.throttledUsec).toBe(250000);
    expect(cpu?.cpuLimit).toBe(2);
  });

  it("treats cpu.max 'max' as unlimited", () => {
    const reader = v2Fixture();
    write("cgroup/cpu.max", "max 100000\n");
    expect(reader.readCpu()?.cpuLimit).toBeNull();
  });

  it("lists container processes largest-RSS first via cgroup.procs", () => {
    const reader = v2Fixture();
    const procs = reader.listProcesses();
    expect(procs.map((p) => p.name)).toEqual(["python3", "gateway"]);
    expect(procs[0].rssBytes).toBe(786432 * 1024);
    expect(procs[0].ppid).toBe(1);
  });

  it("resolves a subtree from /proc/self/cgroup on a bare host", () => {
    write("cgroup/cgroup.controllers", "cpu memory\n");
    write("proc/self/cgroup", "0::/user.slice/gateway.service\n");
    write("cgroup/user.slice/gateway.service/memory.current", "536870912\n");
    write("cgroup/user.slice/gateway.service/memory.max", "2147483648\n");
    write("cgroup/user.slice/gateway.service/memory.stat", "inactive_file 0\n");
    const reader = new CgroupReader({
      cgroupRoot: path.join(root, "cgroup"),
      procRoot: path.join(root, "proc"),
    });
    expect(reader.readMemory()?.currentBytes).toBe(536870912);
    expect(reader.readMemory()?.limitBytes).toBe(2147483648);
  });
});

describe("CgroupReader v1", () => {
  function v1Fixture() {
    write("cgroup/memory/memory.usage_in_bytes", "2147483648\n");
    write("cgroup/memory/memory.limit_in_bytes", "4294967296\n");
    write(
      "cgroup/memory/memory.stat",
      "cache 100\ntotal_cache 536870912\ntotal_rss 1073741824\ntotal_inactive_file 1048576\n",
    );
    write("cgroup/cpuacct/cpuacct.usage", "9000000000\n");
    write("cgroup/cpu/cpu.stat", "nr_periods 10\nnr_throttled 2\nthrottled_time 500000000\n");
    write("cgroup/cpu/cpu.cfs_quota_us", "150000\n");
    write("cgroup/cpu/cpu.cfs_period_us", "100000\n");
    return new CgroupReader({
      cgroupRoot: path.join(root, "cgroup"),
      procRoot: path.join(root, "proc"),
    });
  }

  it("detects v1 and reads memory with the unlimited sentinel", () => {
    const reader = v1Fixture();
    expect(reader.cgroupMode).toBe("v1");
    const mem = reader.readMemory();
    expect(mem?.currentBytes).toBe(2147483648);
    expect(mem?.limitBytes).toBe(4294967296);
    // working set = usage - total_cache (all file cache, not just inactive).
    expect(mem?.workingSetBytes).toBe(2147483648 - 536870912);
    expect(mem?.anonBytes).toBe(1073741824);
    expect(mem?.fileBytes).toBe(536870912);
    // v1 does not publish slab_reclaimable, so it stays unknown, never zero.
    expect(mem?.slabReclaimableBytes).toBeNull();
    write("cgroup/memory/memory.limit_in_bytes", "9223372036854771712\n");
    expect(reader.readMemory()?.limitBytes).toBeNull();
  });

  it("has no PSI on v1", () => {
    const reader = v1Fixture();
    write("cgroup/memory/memory.pressure", "some avg10=50.00 avg60=1.00 avg300=0.00 total=1\n");
    expect(reader.readMemoryPressure()).toBeNull();
  });

  it("converts v1 cpu nanoseconds to usec and reads quota", () => {
    const reader = v1Fixture();
    const cpu = reader.readCpu();
    expect(cpu?.usageUsec).toBe(9000000);
    expect(cpu?.throttledUsec).toBe(500000);
    expect(cpu?.cpuLimit).toBe(1.5);
  });
});

describe("CgroupReader memory envelope", () => {
  /** The node the evicted tenant ran on: 7933248 KiB capacity, 4123 MiB free. */
  function meminfo(totalKb: number, availableKb: number) {
    return (
      `MemTotal:       ${totalKb} kB\n` +
      `MemFree:         204800 kB\n` +
      `MemAvailable:   ${availableKb} kB\n` +
      `Buffers:          51200 kB\n` +
      `Cached:         1048576 kB\n`
    );
  }

  it("reads the node's memory and the protected floor on v2", () => {
    const reader = v2Fixture();
    write("proc/meminfo", meminfo(7933248, 4222464));
    write("cgroup/memory.min", "0\n");
    write("cgroup/memory.low", `${1536 * 1024 ** 2}\n`);
    const envelope = reader.readMemoryEnvelope();
    expect(envelope.nodeTotalBytes).toBe(7933248 * 1024);
    expect(envelope.nodeAvailableBytes).toBe(4222464 * 1024);
    expect(envelope.requestBytes).toBe(1536 * 1024 ** 2);
  });

  it("prefers the larger of memory.min and memory.low", () => {
    const reader = v2Fixture();
    write("proc/meminfo", meminfo(7933248, 4222464));
    write("cgroup/memory.min", `${2048 * 1024 ** 2}\n`);
    write("cgroup/memory.low", `${1536 * 1024 ** 2}\n`);
    expect(reader.readMemoryEnvelope().requestBytes).toBe(2048 * 1024 ** 2);
  });

  it("claims no request when the kernel protects nothing", () => {
    // The common case: MemoryQoS is off, so no request is knowable from
    // inside the container. Null, never a guess -- a fabricated request
    // would become a fabricated ceiling.
    const reader = v2Fixture();
    write("proc/meminfo", meminfo(7933248, 4222464));
    write("cgroup/memory.min", "0\n");
    write("cgroup/memory.low", "0\n");
    expect(reader.readMemoryEnvelope().requestBytes).toBeNull();
  });

  it("reads the v1 soft limit as the request, and its sentinel as none", () => {
    write("cgroup/memory/memory.usage_in_bytes", "2147483648\n");
    write("cgroup/memory/memory.limit_in_bytes", "4294967296\n");
    write("cgroup/memory/memory.soft_limit_in_bytes", `${1536 * 1024 ** 2}\n`);
    write("proc/meminfo", meminfo(7933248, 4222464));
    const reader = new CgroupReader({
      cgroupRoot: path.join(root, "cgroup"),
      procRoot: path.join(root, "proc"),
    });
    expect(reader.readMemoryEnvelope().requestBytes).toBe(1536 * 1024 ** 2);
    write("cgroup/memory/memory.soft_limit_in_bytes", "9223372036854771712\n");
    expect(reader.readMemoryEnvelope().requestBytes).toBeNull();
  });

  it("reports nulls rather than guesses when /proc/meminfo is unreadable", () => {
    const reader = v2Fixture();
    const envelope = reader.readMemoryEnvelope();
    expect(envelope.nodeTotalBytes).toBeNull();
    expect(envelope.nodeAvailableBytes).toBeNull();
  });

  it("reports nulls on a host with no cgroup at all", () => {
    const reader = new CgroupReader({
      cgroupRoot: path.join(root, "missing"),
      procRoot: path.join(root, "missing-proc"),
      forceMode: "none",
    });
    expect(reader.readMemoryEnvelope()).toEqual({
      nodeTotalBytes: null,
      nodeAvailableBytes: null,
      requestBytes: null,
    });
  });
});

describe("CgroupReader fallback", () => {
  it("mode none reports only the current process with a dev envelope", () => {
    const reader = new CgroupReader({
      cgroupRoot: path.join(root, "missing"),
      procRoot: path.join(root, "missing-proc"),
      forceMode: "none",
    });
    expect(reader.readMemory()).toBeNull();
    expect(reader.readCpu()).toBeNull();
    const procs = reader.listProcesses();
    expect(procs).toHaveLength(1);
    expect(procs[0].pid).toBe(process.pid);
    expect(procs[0].rssBytes).toBeGreaterThan(0);
    const dev = CgroupReader.devFallbackMemory();
    expect(dev.limitBytes).toBe(os.totalmem());
    expect(dev.currentBytes).toBeGreaterThan(0);
  });

  it("fails soft on unreadable files", () => {
    write("cgroup/cgroup.controllers", "memory\n");
    // No memory.current at all.
    const reader = new CgroupReader({
      cgroupRoot: path.join(root, "cgroup"),
      procRoot: path.join(root, "proc"),
    });
    expect(reader.readMemory()).toBeNull();
    expect(reader.readCpu()).toBeNull();
  });
});

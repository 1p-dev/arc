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
  write(
    "cgroup/cpu.stat",
    "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\nthrottled_usec 250000\n",
  );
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
    // working set = current - inactive_file
    expect(mem?.workingSetBytes).toBe(1073741824 - 134217728);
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
    write("cgroup/memory/memory.stat", "cache 100\ntotal_inactive_file 1048576\n");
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
    expect(reader.readMemory()?.currentBytes).toBe(2147483648);
    expect(reader.readMemory()?.limitBytes).toBe(4294967296);
    write("cgroup/memory/memory.limit_in_bytes", "9223372036854771712\n");
    expect(reader.readMemory()?.limitBytes).toBeNull();
  });

  it("converts v1 cpu nanoseconds to usec and reads quota", () => {
    const reader = v1Fixture();
    const cpu = reader.readCpu();
    expect(cpu?.usageUsec).toBe(9000000);
    expect(cpu?.throttledUsec).toBe(500000);
    expect(cpu?.cpuLimit).toBe(1.5);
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

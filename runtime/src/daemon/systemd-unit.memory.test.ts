import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execFileMock }));

import { CgroupReader } from "../infra/resource-cgroup.js";
import {
  DEFAULT_EXEC_MEMORY_FRACTION,
  DEFAULT_EXEC_RESERVE_FRACTION,
  resolveExecMemoryAdmission,
} from "../infra/resource-exec-budget.js";
import { resolveMemoryCeilingFor } from "../infra/resource-memory-ceiling.js";
import { DEFAULT_PRESSURE_THRESHOLDS } from "../infra/resource-pressure.js";
import { GATEWAY_SYSTEMD_MEMORY_HIGH, GATEWAY_SYSTEMD_MEMORY_MAX, buildSystemdUnit } from "./systemd-unit.js";
import { installSystemdService } from "./systemd.js";

/**
 * #814: a bare-metal gateway unit carries a memory limit, and that limit is
 * what arms the exec memory guard. Without one the service's cgroup reads
 * `memory.max = max`, exec admission fails open with no budget, and a runaway
 * command is stopped only by the host's OOM killer.
 */

const buildOnHostPath = fileURLToPath(new URL("../../../scripts/deploy/remote/build-on-host.sh", import.meta.url));

function percent(value: string): number {
  const match = /^(\d+(?:\.\d+)?)%$/.exec(value);
  if (!match) {
    throw new Error(`not a percentage: ${value}`);
  }
  return Number(match[1]) / 100;
}

function serviceLines(unit: string): string[] {
  const start = unit.indexOf("[Service]");
  const end = unit.indexOf("[Install]");
  return unit.slice(start, end).split("\n");
}

describe("the gateway unit's memory limit (#814)", () => {
  it("writes MemoryMax and a lower MemoryHigh into [Service]", () => {
    const unit = buildSystemdUnit({
      description: "Player One Gateway",
      programArguments: ["/usr/bin/node", "/opt/player-one/dist/index.js", "gateway", "--port", "18789"],
      environment: {},
    });
    const lines = serviceLines(unit);
    expect(lines).toContain("MemoryMax=80%");
    expect(lines).toContain("MemoryHigh=75%");
    // Exactly one of each: a second line would silently win over the first.
    expect(unit.match(/^MemoryMax=/gm)).toHaveLength(1);
    expect(unit.match(/^MemoryHigh=/gm)).toHaveLength(1);
  });

  it("keeps MemoryHigh above every line Player One steers by, and below the hard limit", () => {
    const max = percent(GATEWAY_SYSTEMD_MEMORY_MAX);
    const high = percent(GATEWAY_SYSTEMD_MEMORY_HIGH);
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThan(1);
    expect(high).toBeLessThan(max);
    // The pressure tracker and exec admission both divide by memory.max, which
    // is all the guard reads. The kernel's throttle line (memory.high) must sit
    // above the pressure tracker's `critical` and above the exec reserve line,
    // so Player One's own graded response always acts first.
    const highShareOfLimit = high / max;
    expect(highShareOfLimit).toBeGreaterThan(DEFAULT_PRESSURE_THRESHOLDS.critical);
    expect(highShareOfLimit).toBeGreaterThan(1 - DEFAULT_EXEC_RESERVE_FRACTION);
  });

  it("regenerating an existing unit (gateway install --force, which `1p update` runs) adds the limit", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "systemd-unit-regen-"));
    try {
      const unitPath = path.join(home, ".config", "systemd", "user", "player-one-gateway.service");
      fs.mkdirSync(path.dirname(unitPath), { recursive: true });
      // A unit from before #814: no memory directive at all.
      const oldUnit = "[Unit]\nDescription=Player One Gateway\n\n[Service]\nExecStart=/usr/bin/node gateway\n";
      fs.writeFileSync(unitPath, oldUnit);
      const systemctlCalls: string[][] = [];
      type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
      execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
        systemctlCalls.push(args);
        cb(null, "", "");
      });

      await installSystemdService({
        env: { HOME: home },
        stdout: { write: () => true } as unknown as NodeJS.WritableStream,
        programArguments: ["/usr/bin/node", "/opt/player-one/dist/index.js", "gateway"],
        environment: {},
      });

      const written = fs.readFileSync(unitPath, "utf8");
      expect(serviceLines(written)).toEqual(expect.arrayContaining(["MemoryMax=80%", "MemoryHigh=75%"]));
      expect(fs.readFileSync(`${unitPath}.bak`, "utf8")).toBe(oldUnit);
      // The new limit reaches the manager before the restart that applies it.
      const verbs = systemctlCalls.map((args) => args.filter((arg) => arg !== "--user")[0]);
      expect(verbs.indexOf("daemon-reload")).toBeGreaterThanOrEqual(0);
      expect(verbs.indexOf("daemon-reload")).toBeLessThan(verbs.indexOf("restart"));
    } finally {
      execFileMock.mockReset();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("the bare-metal deploy applies the same values the generator writes", () => {
    const script = fs.readFileSync(buildOnHostPath, "utf8");
    expect(script).toMatch(new RegExp(`^GATEWAY_MEMORY_MAX="${GATEWAY_SYSTEMD_MEMORY_MAX}"$`, "m"));
    expect(script).toMatch(new RegExp(`^GATEWAY_MEMORY_HIGH="${GATEWAY_SYSTEMD_MEMORY_HIGH}"$`, "m"));
    // And it applies them as a drop-in, only where no MemoryMax is declared.
    expect(script).toContain('"MemoryMax=$GATEWAY_MEMORY_MAX" "MemoryHigh=$GATEWAY_MEMORY_HIGH"');
    expect(script).toMatch(/^\s*ensure_gateway_memory_limit$/m);
  });
});

describe("a unit's MemoryMax arms the exec memory guard (#814)", () => {
  // The cgroup a systemd user service runs in, as /proc/self/cgroup names it.
  const SERVICE_CGROUP = "/user.slice/user-1000.slice/user@1000.service/app.slice/player-one-gateway.service";
  const GIB = 1024 ** 3;
  const HOST_TOTAL = 16 * GIB;
  let root: string;

  function write(rel: string, content: string) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  function hostWithServiceLimit(memoryMax: string): CgroupReader {
    write("cgroup/cgroup.controllers", "cpu memory pids\n");
    write("proc/self/cgroup", `0::${SERVICE_CGROUP}\n`);
    write(`cgroup${SERVICE_CGROUP}/memory.current`, `${2 * GIB}\n`);
    write(`cgroup${SERVICE_CGROUP}/memory.max`, `${memoryMax}\n`);
    write(`cgroup${SERVICE_CGROUP}/memory.stat`, `anon ${1.5 * GIB}\nfile ${0.5 * GIB}\n`);
    write("proc/meminfo", `MemTotal:       ${HOST_TOTAL / 1024} kB\nMemAvailable:   ${(12 * GIB) / 1024} kB\n`);
    return new CgroupReader({ cgroupRoot: path.join(root, "cgroup"), procRoot: path.join(root, "proc") });
  }

  function admit(reader: CgroupReader) {
    const memory = reader.readMemory();
    expect(memory).not.toBeNull();
    const ceiling = resolveMemoryCeilingFor({ reader, memory: memory!, cfg: undefined });
    return {
      memory: memory!,
      ceiling,
      admission: resolveExecMemoryAdmission({
        containerLimitBytes: ceiling.ceilingBytes,
        containerWorkingSetBytes: memory!.workingSetBytes,
        activeReservedBytes: 0,
      }),
    };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "systemd-unit-memory-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("with MemoryMax set, admission hands the supervisor a per-command budget", () => {
    // systemd resolves MemoryMax=80% to bytes when it loads the unit.
    const limit = Math.floor(HOST_TOTAL * percent(GATEWAY_SYSTEMD_MEMORY_MAX));
    const { memory, ceiling, admission } = admit(hostWithServiceLimit(String(limit)));
    expect(memory.limitBytes).toBe(limit);
    expect(ceiling.ceilingBytes).toBe(limit);
    expect(ceiling.boundBy).toBe("limit");
    expect(admission.allowed).toBe(true);
    // A non-null budget is what makes the supervisor start the PSS guard.
    expect(admission.allowed && admission.budget?.memoryLimitBytes).toBe(
      Math.floor(limit * DEFAULT_EXEC_MEMORY_FRACTION),
    );
  });

  it("with no MemoryMax (the #814 state), admission fails open and no guard starts", () => {
    const { memory, ceiling, admission } = admit(hostWithServiceLimit("max"));
    expect(memory.limitBytes).toBeNull();
    expect(ceiling.ceilingBytes).toBeNull();
    expect(admission).toEqual({ allowed: true, budget: null });
  });
});

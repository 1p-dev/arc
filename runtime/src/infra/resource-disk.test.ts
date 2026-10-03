import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendCronRunLog, pruneAllCronRunLogs } from "../cron/run-log.js";
import {
  DiskSafeguardTracker,
  DiskPressureTracker,
  PrivilegedPrincipalHomesSizer,
  applyPrincipalHomesUsage,
  diskAttributionCoverage,
  diskMountAttribution,
  diskRowSizeText,
  diskUnmeasuredText,
  measureDiskAttribution,
  pruneNpxInstallTrees,
  resolveNpxInstallTreeDir,
  runDiskSelfHelp,
  sampleDiskMounts,
  worstDiskFraction,
  type DiskMountSample,
  type DiskMountTarget,
  type DiskUsageEntry,
  type StatfsFn,
} from "./resource-disk.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("DiskPressureTracker", () => {
  it("maps fractions to states with the disk thresholds", () => {
    const tracker = new DiskPressureTracker();
    expect(tracker.update(0.5).state).toBe("ok");
    expect(tracker.update(0.8).state).toBe("elevated");
    expect(tracker.update(0.9).state).toBe("high");
    expect(tracker.update(0.95).state).toBe("critical");
  });

  it("escalates immediately across multiple levels", () => {
    const tracker = new DiskPressureTracker();
    const update = tracker.update(0.96);
    expect(update.state).toBe("critical");
    expect(update.previous).toBe("ok");
    expect(update.changed).toBe(true);
  });

  it("de-escalates one level per sample and only past the 0.03 exit margin", () => {
    const tracker = new DiskPressureTracker();
    tracker.update(0.96); // critical
    // Just below the critical entry threshold but inside the margin: stays.
    expect(tracker.update(0.93).state).toBe("critical");
    // Past the margin (0.95 - 0.03): one level down only.
    expect(tracker.update(0.91).state).toBe("high");
    // Far below everything: still one level per sample.
    expect(tracker.update(0.1).state).toBe("elevated");
    expect(tracker.update(0.1).state).toBe("ok");
  });

  it("fails open to ok on an unknown fraction", () => {
    const tracker = new DiskPressureTracker();
    tracker.update(0.96);
    const update = tracker.update(null);
    expect(update.state).toBe("ok");
    expect(update.changed).toBe(true);
  });

  it("honours custom thresholds", () => {
    const tracker = new DiskPressureTracker({ elevated: 0.5, high: 0.6, critical: 0.7 });
    expect(tracker.update(0.55).state).toBe("elevated");
    expect(tracker.update(0.65).state).toBe("high");
  });
});

function mount(params: { path?: string; freePercent: number }): {
  path: string;
  label: string;
  totalBytes: number;
  freeBytes: number;
  fraction: number;
} {
  const totalBytes = 10_000;
  const freeBytes = totalBytes * (params.freePercent / 100);
  return {
    path: params.path ?? "/state",
    label: params.path ?? "state",
    totalBytes,
    freeBytes,
    fraction: (totalBytes - freeBytes) / totalBytes,
  };
}

describe("DiskSafeguardTracker", () => {
  it("enters immediately at exactly one percent free", () => {
    const tracker = new DiskSafeguardTracker();
    const update = tracker.update([mount({ freePercent: 1 })], 1_000);

    expect(update.transition).toBe("entered");
    expect(update.status).toMatchObject({
      active: true,
      enteredAtMs: 1_000,
      recoverySamples: 0,
    });
    expect(update.status.episodeId).toBeTruthy();
  });

  it("does not enter above one percent free", () => {
    const tracker = new DiskSafeguardTracker();
    const update = tracker.update([mount({ freePercent: 1.01 })], 1_000);

    expect(update.transition).toBeNull();
    expect(update.status.active).toBe(false);
  });

  it("clears only after two consecutive samples at five percent free", () => {
    const tracker = new DiskSafeguardTracker();
    tracker.update([mount({ freePercent: 0.5 })], 1_000);

    expect(tracker.update([mount({ freePercent: 5 })], 2_000).status).toMatchObject({
      active: true,
      recoverySamples: 1,
    });
    expect(tracker.update([mount({ freePercent: 4.99 })], 3_000).status).toMatchObject({
      active: true,
      recoverySamples: 0,
    });
    expect(tracker.update([mount({ freePercent: 8 })], 4_000).status).toMatchObject({
      active: true,
      recoverySamples: 1,
    });
    const cleared = tracker.update([mount({ freePercent: 5 })], 5_000);
    expect(cleared.transition).toBe("cleared");
    expect(cleared.status).toMatchObject({ active: false, recoverySamples: 0 });
  });

  it("keeps the latch active when a mount from the entry sample is unreadable", () => {
    const tracker = new DiskSafeguardTracker();
    tracker.update(
      [mount({ path: "/state", freePercent: 0.5 }), mount({ path: "/workspace", freePercent: 20 })],
      1_000,
    );

    expect(tracker.update([mount({ path: "/state", freePercent: 10 })], 2_000).status).toMatchObject({
      active: true,
      recoverySamples: 0,
    });
    expect(tracker.update([], 3_000).status).toMatchObject({
      active: true,
      recoverySamples: 0,
    });
  });

  it("requires every measured mount to recover", () => {
    const tracker = new DiskSafeguardTracker();
    tracker.update(
      [mount({ path: "/state", freePercent: 0.5 }), mount({ path: "/workspace", freePercent: 20 })],
      1_000,
    );

    tracker.update([mount({ path: "/state", freePercent: 10 }), mount({ path: "/workspace", freePercent: 4 })], 2_000);
    expect(
      tracker.update(
        [mount({ path: "/state", freePercent: 10 }), mount({ path: "/workspace", freePercent: 10 })],
        3_000,
      ).status,
    ).toMatchObject({ active: true, recoverySamples: 1 });
  });
});

describe("sampleDiskMounts", () => {
  it("samples targets and computes the used fraction", async () => {
    const dir = await makeTempDir("disk-sample-");
    const statfs: StatfsFn = async () => ({ totalBytes: 100, freeBytes: 25 });
    const samples = await sampleDiskMounts([{ path: dir, label: "state" }], statfs);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ label: "state", totalBytes: 100, freeBytes: 25 });
    expect(samples[0].fraction).toBeCloseTo(0.75);
  });

  it("dedupes targets that share a filesystem device", async () => {
    const dir = await makeTempDir("disk-dedupe-");
    const sub = path.join(dir, "sub");
    await fs.mkdir(sub);
    const statfs: StatfsFn = async () => ({ totalBytes: 100, freeBytes: 50 });
    const samples = await sampleDiskMounts(
      [
        { path: dir, label: "state" },
        { path: sub, label: "workspace" },
      ],
      statfs,
    );
    // Same temp filesystem: the second target is the same device.
    expect(samples).toHaveLength(1);
    expect(samples[0].label).toBe("state");
  });

  it("fails open per target: missing paths and statfs errors are dropped", async () => {
    const dir = await makeTempDir("disk-failopen-");
    let calls = 0;
    const statfs: StatfsFn = async (p) => {
      calls += 1;
      if (p === dir) {
        throw new Error("statfs exploded");
      }
      return { totalBytes: 100, freeBytes: 50 };
    };
    const targets: DiskMountTarget[] = [
      { path: dir, label: "state" },
      { path: path.join(dir, "does-not-exist"), label: "missing" },
    ];
    const samples = await sampleDiskMounts(targets, statfs);
    expect(samples).toHaveLength(0);
    // The missing path never reached statfs (stat failed first).
    expect(calls).toBe(1);
  });

  it("drops unusable readings and clamps free above total", async () => {
    const dir = await makeTempDir("disk-clamp-");
    const zero: StatfsFn = async () => ({ totalBytes: 0, freeBytes: 0 });
    expect(await sampleDiskMounts([{ path: dir, label: "a" }], zero)).toHaveLength(0);
    const overFree: StatfsFn = async () => ({ totalBytes: 100, freeBytes: 150 });
    const samples = await sampleDiskMounts([{ path: dir, label: "a" }], overFree);
    expect(samples[0].freeBytes).toBe(100);
    expect(samples[0].fraction).toBe(0);
  });

  it("worstDiskFraction picks the fullest mount", () => {
    expect(worstDiskFraction([])).toBeNull();
    expect(
      worstDiskFraction([
        { path: "/a", label: "a", totalBytes: 100, freeBytes: 50, fraction: 0.5 },
        { path: "/b", label: "b", totalBytes: 100, freeBytes: 10, fraction: 0.9 },
      ]),
    ).toBe(0.9);
  });
});

describe("sampleDiskMounts root-filesystem detection", () => {
  // Whether the unattributed remainder contains the OS is what decides the
  // label the operator reads, and it is answerable without any platform
  // sniffing: is this mount the same filesystem as `/`?
  it("marks a mount that shares the root filesystem", async () => {
    const dir = await makeTempDir("disk-root-fs-");
    const [sample] = await sampleDiskMounts([{ path: dir, label: "state" }], async () => ({
      totalBytes: 100,
      freeBytes: 50,
    }));
    const rootDev = (await fs.stat("/")).dev;
    const dirDev = (await fs.stat(dir)).dev;
    expect(sample.sharesRootFilesystem).toBe(rootDev === dirDev);
  });
});

describe("measureDiskAttribution", () => {
  it("sums the known growers, largest first, ignoring symlinks", async () => {
    const stateDir = await makeTempDir("disk-attr-");
    await fs.mkdir(path.join(stateDir, "media"));
    await fs.writeFile(path.join(stateDir, "media", "big.bin"), Buffer.alloc(10_000));
    await fs.mkdir(path.join(stateDir, "agents", "main", "sessions"), { recursive: true });
    await fs.writeFile(path.join(stateDir, "agents", "main", "sessions", "t.jsonl"), Buffer.alloc(2_000));
    await fs.writeFile(path.join(stateDir, "sessions.db"), Buffer.alloc(500));
    try {
      await fs.symlink(path.join(stateDir, "media"), path.join(stateDir, "logs"));
    } catch {
      // Symlink creation may need privileges on Windows; the walk skips
      // symlinks either way, this just strengthens the assertion when it can.
    }
    const entries = await measureDiskAttribution({ stateDir });
    const labels = entries.map((entry) => entry.label);
    expect(labels[0]).toBe("media");
    expect(entries[0].bytes).toBe(10_000);
    expect(labels).toContain("sessions");
    expect(labels).toContain("databases");
    // The symlinked logs dir must not double-count media.
    const logs = entries.find((entry) => entry.label === "logs");
    expect(logs).toBeUndefined();
  });

  it("marks entries truncated when the entry budget runs out", async () => {
    const stateDir = await makeTempDir("disk-attr-budget-");
    const media = path.join(stateDir, "media");
    await fs.mkdir(media);
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(path.join(media, `f${i}.bin`), Buffer.alloc(10));
    }
    const entries = await measureDiskAttribution({ stateDir, entryBudget: 5 });
    const mediaEntry = entries.find((entry) => entry.label === "media");
    expect(mediaEntry?.truncated).toBe(true);
  });

  it("marks entries truncated when the time budget runs out", async () => {
    const stateDir = await makeTempDir("disk-attr-time-");
    const media = path.join(stateDir, "media");
    await fs.mkdir(media);
    await fs.writeFile(path.join(media, "f.bin"), Buffer.alloc(10));
    const entries = await measureDiskAttribution({ stateDir, timeBudgetMs: -1 });
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((entry) => entry.truncated)).toBe(true);
    expect(entries.every((entry) => entry.bytes === 0)).toBe(true);
  });

  it("includes per-agent workspace-<id> dirs under the state dir", async () => {
    const stateDir = await makeTempDir("disk-attr-ws-");
    const agentWs = path.join(stateDir, "workspace-agent1");
    await fs.mkdir(agentWs);
    await fs.writeFile(path.join(agentWs, "clone.bin"), Buffer.alloc(5_000));
    const entries = await measureDiskAttribution({ stateDir });
    const workspace = entries.find((entry) => entry.label === "workspace");
    expect(workspace?.bytes).toBe(5_000);
  });

  it("measures a state dir it has never heard of, instead of leaving it unattributed", async () => {
    // The regression this locks down: the target list was hand-maintained, so
    // directories added later (runtime-principals, tools, browser -- 7 GB on
    // the tenant that exposed this) were never measured, and the UI showed
    // them as "System", i.e. as though they were not ours at all.
    const stateDir = await makeTempDir("disk-attr-discover-");
    await fs.mkdir(path.join(stateDir, "runtime-principals", "homes"), { recursive: true });
    await fs.writeFile(path.join(stateDir, "runtime-principals", "homes", "big.bin"), Buffer.alloc(9_000));
    await fs.mkdir(path.join(stateDir, "a-brand-new-thing"));
    await fs.writeFile(path.join(stateDir, "a-brand-new-thing", "x.bin"), Buffer.alloc(3_000));

    const entries = await measureDiskAttribution({ stateDir });
    expect(entries.find((entry) => entry.label === "runtime-principals")?.bytes).toBe(9_000);
    expect(entries.find((entry) => entry.label === "a-brand-new-thing")?.bytes).toBe(3_000);
  });

  it("groups the skill trees and loose root files into recognisable labels", async () => {
    const stateDir = await makeTempDir("disk-attr-labels-");
    await fs.mkdir(path.join(stateDir, "skill-data"));
    await fs.writeFile(path.join(stateDir, "skill-data", "a.bin"), Buffer.alloc(1_000));
    await fs.mkdir(path.join(stateDir, "custom-skills"));
    await fs.writeFile(path.join(stateDir, "custom-skills", "b.bin"), Buffer.alloc(2_000));
    await fs.writeFile(path.join(stateDir, "vault.db"), Buffer.alloc(4_000));
    await fs.writeFile(path.join(stateDir, "oauth-debug.log"), Buffer.alloc(500));
    await fs.writeFile(path.join(stateDir, "site-settings.json"), Buffer.alloc(250));

    const entries = await measureDiskAttribution({ stateDir });
    // Both skill trees merge under one label rather than fragmenting the bar.
    expect(entries.find((entry) => entry.label === "skills")?.bytes).toBe(3_000);
    // vault.db was never in the old hardcoded database list.
    expect(entries.find((entry) => entry.label === "databases")?.bytes).toBe(4_000);
    expect(entries.find((entry) => entry.label === "logs")?.bytes).toBe(500);
    expect(entries.find((entry) => entry.label === "other")?.bytes).toBe(250);
  });

  it("also measures the openclaw home, merging labels it shares with the state dir", async () => {
    const stateDir = await makeTempDir("disk-attr-home-state-");
    const home = await makeTempDir("disk-attr-home-");
    await fs.mkdir(path.join(stateDir, "jobs"));
    await fs.writeFile(path.join(stateDir, "jobs", "a.bin"), Buffer.alloc(1_000));
    await fs.mkdir(path.join(home, "jobs"));
    await fs.writeFile(path.join(home, "jobs", "b.bin"), Buffer.alloc(2_000));
    await fs.mkdir(path.join(home, "workspaces", "main"), { recursive: true });
    await fs.writeFile(path.join(home, "workspaces", "main", "repo.bin"), Buffer.alloc(7_000));

    const entries = await measureDiskAttribution({ stateDir, easyHome: home });
    // ~/.openclaw/jobs was invisible before: only <stateDir>/jobs was watched.
    expect(entries.find((entry) => entry.label === "jobs")?.bytes).toBe(3_000);
    expect(entries.find((entry) => entry.label === "workspace")?.bytes).toBe(7_000);
  });

  it("shares the entry budget round-robin so a late target is not starved", async () => {
    // The live failure: the workspaces tree was walked last, the budget was
    // already spent, and 5.5 GB of it silently became "System".
    const stateDir = await makeTempDir("disk-attr-fair-");
    const hog = path.join(stateDir, "agents");
    await fs.mkdir(hog);
    for (let i = 0; i < 200; i++) {
      await fs.writeFile(path.join(hog, `f${i}.bin`), Buffer.alloc(10));
    }
    const late = path.join(stateDir, "workspaces");
    await fs.mkdir(late);
    for (let i = 0; i < 200; i++) {
      await fs.writeFile(path.join(late, `f${i}.bin`), Buffer.alloc(10));
    }

    // Enough budget for roughly half the tree: first-come spending would give
    // the whole of it to one target and nothing at all to the other.
    const entries = await measureDiskAttribution({ stateDir, entryBudget: 200 });
    const sessions = entries.find((entry) => entry.label === "sessions");
    const workspace = entries.find((entry) => entry.label === "workspace");
    expect(sessions?.bytes).toBeGreaterThan(0);
    expect(workspace?.bytes).toBeGreaterThan(0);
    expect(sessions?.truncated).toBe(true);
    expect(workspace?.truncated).toBe(true);
  });

  it("bounds queued paths on a wide directory instead of growing the heap", async () => {
    // The entry budget limits pops, not pushes, so one very wide directory
    // used to queue every child before a single byte was counted. The pending
    // ceiling caps that, and the label must go out truncated rather than
    // reporting its partial size as final.
    const stateDir = await makeTempDir("disk-attr-wide-");
    const wide = path.join(stateDir, "media");
    await fs.mkdir(wide);
    await Promise.all(
      Array.from({ length: 300 }, (_, i) => fs.writeFile(path.join(wide, `f${i}.bin`), Buffer.alloc(10))),
    );
    const before = process.memoryUsage().heapUsed;
    const entries = await measureDiskAttribution({ stateDir, maxPending: 50 });
    const media = entries.find((entry) => entry.label === "media");
    expect(media?.truncated).toBe(true);
    // The walk must not retain its queue once it has the totals.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(32 * 1024 * 1024);
  });

  it("reports a directory it may not read instead of letting it vanish", async () => {
    // On a tenant, runtime-principals/homes is root-owned 711 with per-principal
    // drwx------ homes, so the runtime's own user can never size it -- 3.9 GB on
    // the instance that prompted this work. Swallowing the EACCES dropped the
    // label entirely and moved those bytes into the residual, where they read
    // as the machine's own files.
    const stateDir = await makeTempDir("disk-attr-denied-");
    const locked = path.join(stateDir, "runtime-principals");
    await fs.mkdir(locked);
    await fs.writeFile(path.join(locked, "secret.bin"), Buffer.alloc(4_000));
    try {
      await fs.chmod(locked, 0o000);
    } catch {
      return; // Platforms without POSIX modes cannot exercise this.
    }
    let denied = false;
    try {
      await fs.readdir(locked);
    } catch {
      denied = true;
    }
    if (!denied) {
      await fs.chmod(locked, 0o700);
      return; // Running as root: the walk legitimately can read it.
    }

    const entries = await measureDiskAttribution({ stateDir });
    await fs.chmod(locked, 0o700);

    const entry = entries.find((item) => item.label === "runtime-principals");
    expect(entry).toBeDefined();
    expect(entry?.truncated).toBe(true);
    // `unreadable` is what lets the UI print "not measurable" instead of a
    // misleading 0 B, and distinguishes this from an unlucky truncated scan.
    expect(entry?.unreadable).toBe(true);
  });

  it("names which workspace is filling the disk, not just that workspaces are big", async () => {
    // "workspace: 7.7 GB" tells an operator nothing actionable. Container
    // categories report their largest contributors so the answer is a name.
    const stateDir = await makeTempDir("disk-attr-children-");
    const home = await makeTempDir("disk-attr-children-home-");
    for (const [name, size] of [
      ["big-project", 9_000],
      ["small-project", 1_000],
    ] as const) {
      await fs.mkdir(path.join(home, "workspaces", name), { recursive: true });
      await fs.writeFile(path.join(home, "workspaces", name, "f.bin"), Buffer.alloc(size));
    }

    const entries = await measureDiskAttribution({ stateDir, easyHome: home });
    const workspace = entries.find((entry) => entry.label === "workspace");
    expect(workspace?.bytes).toBe(10_000);
    expect(workspace?.children?.map((child) => [child.name, child.bytes])).toEqual([
      ["big-project", 9_000],
      ["small-project", 1_000],
    ]);
  });

  it("leaves a single-contributor category without a pointless drill-down", async () => {
    const stateDir = await makeTempDir("disk-attr-onechild-");
    await fs.mkdir(path.join(stateDir, "media"));
    await fs.writeFile(path.join(stateDir, "media", "a.bin"), Buffer.alloc(2_000));
    const entries = await measureDiskAttribution({ stateDir });
    expect(entries.find((entry) => entry.label === "media")?.children).toBeUndefined();
  });

  it("folds the tail into `other` rather than dropping its bytes", async () => {
    // Dropping past topN would move measured bytes back into the residual --
    // inflating the very number the breakdown exists to explain.
    const stateDir = await makeTempDir("disk-attr-topn-");
    for (let i = 0; i < 6; i++) {
      const dir = path.join(stateDir, `grower-${i}`);
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, "f.bin"), Buffer.alloc(1_000));
    }
    const entries = await measureDiskAttribution({ stateDir, topN: 2 });
    expect(entries).toHaveLength(3);
    const total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    expect(total).toBe(6_000);
    expect(entries.find((entry) => entry.label === "other")?.bytes).toBe(4_000);
  });
});

describe("attribution coverage (#918)", () => {
  const GIB = 1024 ** 3;
  const mount = (mountPath: string, totalGib: number, freeGib: number): DiskMountSample => ({
    path: mountPath,
    label: path.basename(mountPath),
    totalBytes: totalGib * GIB,
    freeBytes: freeGib * GIB,
    fraction: (totalGib - freeGib) / totalGib,
  });
  const row = (label: string, rowPath: string, gib: number, truncated = false): DiskUsageEntry => ({
    label,
    path: rowPath,
    bytes: gib * GIB,
    truncated,
  });
  const gib = (bytes: number) => `${bytes / GIB} GiB`;

  it("states the used space the rows leave unmeasured, per mount", () => {
    // The ai.host.example.com reading: 21 GB used, rows totalling 12.5, two of them cut short by the scan.
    const [state] = diskMountAttribution(
      [mount("/data/state", 30, 9)],
      [
        row("workspaces", "/data/state/workspaces", 6, true),
        row("tools", "/data/state/tools", 4.5, true),
        row("sessions", "/data/state/agents", 2),
      ],
    );
    expect(state.usedBytes).toBe(21 * GIB);
    expect(state.attributedBytes).toBe(12.5 * GIB);
    expect(state.unmeasuredBytes).toBe(8.5 * GIB);
    expect(state.scanComplete).toBe(false);
  });

  it("counts an unreadable row as an incomplete scan even when it is not marked truncated", () => {
    const [state] = diskMountAttribution(
      [mount("/data/state", 30, 9)],
      [
        {
          label: "runtime-principals",
          path: "/data/state/runtime-principals",
          bytes: 0,
          truncated: false,
          unreadable: true,
        },
      ],
    );
    expect(state.scanComplete).toBe(false);
  });

  it("puts each row on its longest-prefix mount and the folded other row on the first", () => {
    const [state, workspace] = diskMountAttribution(
      [mount("/data/state", 100, 50), mount("/home/node/.openclaw/workspace", 50, 10)],
      [
        row("other", "", 3),
        row("workspace", "/home/node/.openclaw/workspace", 20, true),
        row("sessions", "/data/state/agents", 7),
      ],
    );
    expect(state.entries.map((entry) => entry.label)).toEqual(["other", "sessions"]);
    expect(state.attributedBytes).toBe(10 * GIB);
    expect(state.scanComplete).toBe(true);
    expect(workspace.entries.map((entry) => entry.label)).toEqual(["workspace"]);
    expect(workspace.unmeasuredBytes).toBe(20 * GIB);
    expect(workspace.scanComplete).toBe(false);
  });

  it("is conclusive only for a complete scan whose remainder cannot outrank the largest row", () => {
    const mounts = [mount("/data/state", 100, 80)];
    const complete = diskAttributionCoverage(mounts, [
      row("media", "/data/state/media", 12),
      row("sessions", "/data/state/agents", 6),
    ]);
    expect(complete).toMatchObject({ conclusive: true, scanComplete: true, unmeasuredBytes: 2 * GIB });
    expect(complete?.largest.label).toBe("media");

    const bigRemainder = diskAttributionCoverage(mounts, [
      row("media", "/data/state/media", 3),
      row("sessions", "/data/state/agents", 1),
    ]);
    expect(bigRemainder).toMatchObject({ conclusive: false, scanComplete: true, unmeasuredBytes: 16 * GIB });

    const truncated = diskAttributionCoverage(mounts, [
      row("media", "/data/state/media", 12, true),
      row("sessions", "/data/state/agents", 7),
    ]);
    expect(truncated).toMatchObject({ conclusive: false, scanComplete: false });
  });

  it("sums the remainder over every mount", () => {
    const coverage = diskAttributionCoverage(
      [mount("/data/state", 100, 50), mount("/home/node/.openclaw/workspace", 50, 10)],
      [row("sessions", "/data/state/agents", 40), row("workspace", "/home/node/.openclaw/workspace", 30)],
    );
    expect(coverage).toMatchObject({ usedBytes: 90 * GIB, attributedBytes: 70 * GIB, unmeasuredBytes: 20 * GIB });
  });

  it("has nothing to qualify before attribution has run", () => {
    expect(diskAttributionCoverage([mount("/data/state", 100, 50)], undefined)).toBeNull();
    expect(diskAttributionCoverage([mount("/data/state", 100, 50)], [])).toBeNull();
  });

  it("never names a truncated row without 'at least', nor sizes an unreadable one", () => {
    expect(diskRowSizeText(row("tools", "/data/state/tools", 3, true), gib)).toBe("at least 3 GiB");
    expect(diskRowSizeText(row("media", "/data/state/media", 3), gib)).toBe("3 GiB");
    expect(
      diskRowSizeText({ label: "runtime-principals", path: "/x", bytes: 0, truncated: true, unreadable: true }, gib),
    ).toBe("not measurable");
  });

  it("phrases the remainder with its share of used space, and says nothing when there is none", () => {
    const mounts = [mount("/data/state", 100, 80)];
    const partial = diskAttributionCoverage(mounts, [row("media", "/data/state/media", 5, true)]);
    expect(partial && diskUnmeasuredText(partial, gib)).toBe("15 GiB (75% of used) not measured");
    const covered = diskAttributionCoverage(mounts, [row("media", "/data/state/media", 20)]);
    expect(covered && diskUnmeasuredText(covered, gib)).toBe("");
  });
});

describe("privileged principal-home sizing (#396)", () => {
  it("merges the helper total into an unreadable runtime-principals entry", () => {
    const entries: DiskUsageEntry[] = [
      {
        label: "runtime-principals",
        path: "/s/runtime-principals",
        bytes: 1_000,
        truncated: true,
        unreadable: true,
      },
      { label: "media", path: "/s/media", bytes: 5_000, truncated: false },
    ];
    applyPrincipalHomesUsage(entries, { totalBytes: 500_000, atMs: 1 });
    const principals = entries.find((entry) => entry.label === "runtime-principals");
    // Walked bytes (keys, registry) plus the helper's homes total.
    expect(principals?.bytes).toBe(501_000);
    expect(principals?.unreadable).toBeUndefined();
    expect(principals?.truncated).toBe(false);
    expect(entries.find((entry) => entry.label === "media")?.bytes).toBe(5_000);
  });

  it("keeps a budget truncation truncated after the merge", () => {
    const entries: DiskUsageEntry[] = [
      { label: "runtime-principals", path: "/s/rp", bytes: 0, truncated: true, unreadable: true },
    ];
    applyPrincipalHomesUsage(entries, { totalBytes: 1, atMs: 1 }, { budgetTruncated: true });
    expect(entries[0].truncated).toBe(true);
    expect(entries[0].unreadable).toBeUndefined();
  });

  it("changes nothing without a completed figure or without a permission failure", () => {
    const unreadable: DiskUsageEntry[] = [
      { label: "runtime-principals", path: "", bytes: 0, truncated: true, unreadable: true },
    ];
    applyPrincipalHomesUsage(unreadable, null);
    expect(unreadable[0].unreadable).toBe(true);
    expect(unreadable[0].bytes).toBe(0);

    const readable: DiskUsageEntry[] = [{ label: "runtime-principals", path: "", bytes: 700, truncated: false }];
    applyPrincipalHomesUsage(readable, { totalBytes: 500, atMs: 1 });
    expect(readable[0].bytes).toBe(700);
  });

  it("attributes root-only homes through the sizer during a real walk", async () => {
    const stateDir = await makeTempDir("disk-attr-privileged-");
    const homes = path.join(stateDir, "runtime-principals", "homes");
    await fs.mkdir(homes, { recursive: true });
    // Owner-denied stands in for the tenant's root-owned drwx------ homes.
    await fs.chmod(homes, 0o000);
    const seen: string[] = [];
    const sizer = {
      ensureFresh: (dir: string) => {
        seen.push(dir);
      },
      getCompleted: () => ({ totalBytes: 123_456, atMs: 1 }),
    };
    try {
      const entries = await measureDiskAttribution({ stateDir, principalHomesSizer: sizer });
      const principals = entries.find((entry) => entry.label === "runtime-principals");
      expect(principals?.bytes).toBe(123_456);
      expect(principals?.unreadable).toBeUndefined();
      expect(principals?.truncated).toBe(false);
      expect(seen).toEqual([stateDir]);
    } finally {
      await fs.chmod(homes, 0o700);
    }
  });

  it("parses and caches the helper payload", async () => {
    const sizer = new PrivilegedPrincipalHomesSizer(
      async () =>
        '{"version":1,"homes":[{"username":"ocr-1234567890abcdef12345678","kb":100}],"totalKb":100,"truncated":false}\n',
      60_000,
      async () => {},
    );
    await sizer.ensureFresh("/data/state", 1_000);
    expect(sizer.getCompleted()?.totalBytes).toBe(102_400);
  });

  it("caches a failed helper attempt for the TTL instead of retrying each pass", async () => {
    let calls = 0;
    const sizer = new PrivilegedPrincipalHomesSizer(
      async () => {
        calls += 1;
        throw new Error("sudo: a password is required");
      },
      60_000,
      async () => {},
    );
    await sizer.ensureFresh("/data/state", 1_000);
    await sizer.ensureFresh("/data/state", 2_000);
    expect(calls).toBe(1);
    expect(sizer.getCompleted()).toBeNull();
    await sizer.ensureFresh("/data/state", 70_000);
    expect(calls).toBe(2);
  });

  it("rejects an invalid helper payload without caching a figure", async () => {
    const sizer = new PrivilegedPrincipalHomesSizer(
      async () => '{"version":2,"totalKb":"x"}',
      60_000,
      async () => {},
    );
    await sizer.ensureFresh("/data/state", 1_000);
    expect(sizer.getCompleted()).toBeNull();
  });
});

describe("pruneAllCronRunLogs", () => {
  it("shrinks oversized logs, leaves small ones, ignores non-jsonl files", async () => {
    const cronDir = await makeTempDir("disk-cron-");
    const storePath = path.join(cronDir, "jobs.json");
    const runsDir = path.join(cronDir, "runs");
    await fs.mkdir(runsDir);
    const bigLines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(100) }));
    await fs.writeFile(path.join(runsDir, "big.jsonl"), `${bigLines.join("\n")}\n`);
    await fs.writeFile(path.join(runsDir, "small.jsonl"), `${JSON.stringify({ ok: 1 })}\n`);
    await fs.writeFile(path.join(runsDir, "not-a-log.txt"), "x".repeat(20_000));

    const pruned = await pruneAllCronRunLogs({ storePath, maxBytes: 1_000, keepLines: 10 });
    expect(pruned).toBe(1);

    const big = await fs.readFile(path.join(runsDir, "big.jsonl"), "utf-8");
    expect(big.trim().split("\n")).toHaveLength(10);
    const untouched = await fs.stat(path.join(runsDir, "not-a-log.txt"));
    expect(untouched.size).toBe(20_000);
  });

  it("returns 0 when the runs dir does not exist", async () => {
    const cronDir = await makeTempDir("disk-cron-empty-");
    expect(await pruneAllCronRunLogs({ storePath: path.join(cronDir, "jobs.json") })).toBe(0);
  });

  it("serialises with concurrent appends instead of dropping them", async () => {
    const cronDir = await makeTempDir("disk-cron-race-");
    const storePath = path.join(cronDir, "jobs.json");
    const logPath = path.join(cronDir, "runs", "job.jsonl");
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.writeFile(logPath, `${Array.from({ length: 50 }, (_, i) => JSON.stringify({ i })).join("\n")}\n`);
    const append = appendCronRunLog(logPath, { atMs: 1, jobId: "job", action: "finished" } as never, {
      maxBytes: 10_000_000,
      keepLines: 10_000,
    });
    const sweep = pruneAllCronRunLogs({ storePath, maxBytes: 100, keepLines: 5 });
    await Promise.all([append, sweep]);
    const lines = (await fs.readFile(logPath, "utf-8")).trim().split("\n");
    // Whatever the interleaving, the file is valid JSONL and bounded.
    expect(lines.length).toBeLessThanOrEqual(6);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});

describe("pruneNpxInstallTrees", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Build one `_npx/<hash>` tree with the shape npx actually creates. */
  async function makeTree(
    npxDir: string,
    hash: string,
    opts: { spec?: string; atMs: number; mtMs: number; sizeBytes?: number },
  ): Promise<string> {
    const dir = path.join(npxDir, hash);
    const modules = path.join(dir, "node_modules");
    await fs.mkdir(modules, { recursive: true });
    await fs.writeFile(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: opts.spec ? { [opts.spec]: "^1.0.0" } : {} }),
    );
    await fs.writeFile(path.join(modules, ".package-lock.json"), "{}");
    await fs.writeFile(path.join(modules, "payload.bin"), "x".repeat(opts.sizeBytes ?? 1024));
    // Deepest first: touching a child rewrites its parent's mtime.
    for (const target of [
      path.join(modules, "payload.bin"),
      path.join(modules, ".package-lock.json"),
      modules,
      path.join(dir, "package.json"),
      dir,
    ]) {
      await fs.utimes(target, new Date(opts.atMs), new Date(opts.mtMs));
    }
    return dir;
  }

  it("removes a tree nothing has touched for longer than the age limit", async () => {
    const npxDir = await makeTempDir("npx-prune-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const stale = await makeTree(npxDir, "aaaa", {
      spec: "@agentclientprotocol/claude-agent-acp",
      atMs: nowMs - 50 * DAY_MS,
      mtMs: nowMs - 50 * DAY_MS,
      sizeBytes: 4096,
    });

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.scanned).toBe(1);
    expect(result.removed).toHaveLength(1);
    expect(result.removed[0].spec).toBe("@agentclientprotocol/claude-agent-acp@^1.0.0");
    expect(result.removed[0].unusedDays).toBe(50);
    expect(result.removed[0].bytes).toBeGreaterThanOrEqual(4096);
    expect(result.bytesReclaimed).toBe(result.removed[0].bytes);
    expect(result.errors).toEqual([]);
    await expect(fs.stat(stale)).rejects.toThrow();
  });

  it("keeps a tree that is still being used, even though npx never rewrites it", async () => {
    // The regression this pins: re-running an existing spec reuses the tree
    // without touching mtime, so an mtime-only rule deletes the adapter we
    // launch every day and pays a ~500 MB re-download for it.
    const npxDir = await makeTempDir("npx-prune-atime-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const inUse = await makeTree(npxDir, "bbbb", {
      spec: "@agentclientprotocol/codex-acp",
      atMs: nowMs - 2 * DAY_MS,
      mtMs: nowMs - 60 * DAY_MS,
    });

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.removed).toEqual([]);
    await expect(fs.stat(inUse)).resolves.toBeDefined();
  });

  it("prunes a stale tree whose root was walked over by something else", async () => {
    // The live failure this pins (2026-08-17): reading a DIRECTORY updates its
    // atime, and the disk attribution pass walks the state dir every half hour,
    // so trusting the tree root's atime made every tree look freshly used and
    // the first live run pruned nothing. Only the manifests, which a walk stats
    // but never reads, carry an honest last-used time.
    const npxDir = await makeTempDir("npx-prune-walked-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const stale = await makeTree(npxDir, "dead0", {
      spec: "@agentclientprotocol/claude-agent-acp",
      atMs: nowMs - 40 * DAY_MS,
      mtMs: nowMs - 40 * DAY_MS,
    });
    // What a `du` leaves behind: the root's atime is now, the manifests are not.
    await fs.utimes(stale, new Date(nowMs), new Date(nowMs - 40 * DAY_MS));

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.removed).toHaveLength(1);
    await expect(fs.stat(stale)).rejects.toThrow();
  });

  it("keeps a tree whose root mtime is recent even with no readable manifest", async () => {
    const npxDir = await makeTempDir("npx-prune-nomanifest-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const dir = path.join(npxDir, "bare0");
    await fs.mkdir(dir, { recursive: true });
    await fs.utimes(dir, new Date(nowMs - 40 * DAY_MS), new Date(nowMs));

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.scanned).toBe(1);
    expect(result.removed).toEqual([]);
    await expect(fs.stat(dir)).resolves.toBeDefined();
  });

  it("never follows a symlink out of the cache directory", async () => {
    const npxDir = await makeTempDir("npx-prune-symlink-");
    const outside = await makeTempDir("npx-prune-outside-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    // Something precious, linked to from inside the cache.
    await fs.mkdir(path.join(outside, "node_modules"), { recursive: true });
    await fs.writeFile(path.join(outside, "customer-data.txt"), "not a cache");
    await fs.utimes(outside, new Date(nowMs - 90 * DAY_MS), new Date(nowMs - 90 * DAY_MS));
    await fs.symlink(outside, path.join(npxDir, "linked"), "dir");

    // And a real stale tree beside it, so the pass is doing work either way.
    const real = await makeTree(npxDir, "aged0", {
      atMs: nowMs - 40 * DAY_MS,
      mtMs: nowMs - 40 * DAY_MS,
    });

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.removed.map((tree) => tree.dir)).toEqual([real]);
    await expect(fs.stat(path.join(outside, "customer-data.txt"))).resolves.toBeDefined();
    await expect(fs.lstat(path.join(npxDir, "linked"))).resolves.toBeDefined();
  });

  it("removes only children of a directory named _npx, never the cache root", async () => {
    const cacheDir = await makeTempDir("npx-prune-root-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const npxDir = path.join(cacheDir, "_npx");
    await fs.mkdir(npxDir);
    // A sibling of _npx that a careless glob could reach.
    const cacache = path.join(cacheDir, "_cacache");
    await fs.mkdir(path.join(cacache, "node_modules"), { recursive: true });
    await fs.utimes(cacache, new Date(nowMs - 90 * DAY_MS), new Date(nowMs - 90 * DAY_MS));
    const stale = await makeTree(npxDir, "aged1", {
      atMs: nowMs - 40 * DAY_MS,
      mtMs: nowMs - 40 * DAY_MS,
    });

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.removed.map((tree) => tree.dir)).toEqual([stale]);
    await expect(fs.stat(cacache)).resolves.toBeDefined();
    await expect(fs.stat(npxDir)).resolves.toBeDefined();
  });

  it("keeps a freshly installed tree", async () => {
    const npxDir = await makeTempDir("npx-prune-fresh-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const fresh = await makeTree(npxDir, "cccc", { atMs: nowMs, mtMs: nowMs });

    const result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });

    expect(result.scanned).toBe(1);
    expect(result.removed).toEqual([]);
    await expect(fs.stat(fresh)).resolves.toBeDefined();
  });

  it("prunes what it can when one tree cannot be removed, and never throws", async () => {
    const npxDir = await makeTempDir("npx-prune-partial-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const locked = await makeTree(npxDir, "dddd", {
      atMs: nowMs - 40 * DAY_MS,
      mtMs: nowMs - 40 * DAY_MS,
    });
    const removable = await makeTree(npxDir, "eeee", {
      atMs: nowMs - 40 * DAY_MS,
      mtMs: nowMs - 40 * DAY_MS,
    });
    // Trees belong to other principals on a tenant; the read-only parent is the
    // portable stand-in for "we are not allowed to unlink this".
    await fs.chmod(locked, 0o500);

    let result: Awaited<ReturnType<typeof pruneNpxInstallTrees>>;
    try {
      result = await pruneNpxInstallTrees({ nowMs, maxAgeMs: 14 * DAY_MS, npxDir });
    } finally {
      await fs.chmod(locked, 0o700);
    }

    expect(result.removed.map((tree) => tree.dir)).toEqual([removable]);
    await expect(fs.stat(locked)).resolves.toBeDefined();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(locked);
  });

  it.each([
    ["an unusable clock", { nowMs: Number.NaN, maxAgeMs: 14 * DAY_MS }],
    ["a zero age limit", { nowMs: Date.parse("2026-08-17T12:00:00Z"), maxAgeMs: 0 }],
    ["a negative age limit", { nowMs: Date.parse("2026-08-17T12:00:00Z"), maxAgeMs: -1 }],
  ])("refuses to treat %s as a licence to delete everything", async (_label, args) => {
    // NaN <= limit is false, so an unchecked comparison would fall THROUGH to
    // the delete and take the whole cache with it. Every guard fails closed.
    const npxDir = await makeTempDir("npx-prune-guard-");
    const fresh = await makeTree(npxDir, "keep0", {
      atMs: Date.parse("2026-08-17T12:00:00Z"),
      mtMs: Date.parse("2026-08-17T12:00:00Z"),
    });

    const result = await pruneNpxInstallTrees({ ...args, npxDir });

    expect(result.removed).toEqual([]);
    await expect(fs.stat(fresh)).resolves.toBeDefined();
  });

  it("refuses a relative directory, so rm can never act on the working directory", async () => {
    const result = await pruneNpxInstallTrees({
      nowMs: Date.now(),
      npxDir: "relative/_npx",
    });
    expect(result.removed).toEqual([]);
    expect(result.errors[0]).toContain("non-absolute");
  });

  it("refuses a cache whose _npx is a symlink to somewhere else", async () => {
    const cacheDir = await makeTempDir("npx-resolve-link-");
    const elsewhere = await makeTempDir("npx-resolve-target-");
    await fs.symlink(elsewhere, path.join(cacheDir, "_npx"), "dir");
    const previous = process.env.NPM_CONFIG_CACHE;
    process.env.NPM_CONFIG_CACHE = cacheDir;
    try {
      expect(resolveNpxInstallTreeDir()).toBeNull();
    } finally {
      if (previous === undefined) {
        delete process.env.NPM_CONFIG_CACHE;
      } else {
        process.env.NPM_CONFIG_CACHE = previous;
      }
    }
  });

  it("reports nothing when the host has no npx cache directory", async () => {
    const result = await pruneNpxInstallTrees({ nowMs: Date.now(), npxDir: null });
    expect(result).toMatchObject({ npxDir: null, scanned: 0, removed: [], bytesReclaimed: 0 });
    expect(result.errors).toEqual([]);
  });

  it("resolves the cache directory from NPM_CONFIG_CACHE, not a guessed home", async () => {
    const cacheDir = await makeTempDir("npx-resolve-");
    const previous = process.env.NPM_CONFIG_CACHE;
    process.env.NPM_CONFIG_CACHE = cacheDir;
    try {
      expect(resolveNpxInstallTreeDir()).toBeNull();
      await fs.mkdir(path.join(cacheDir, "_npx"));
      expect(resolveNpxInstallTreeDir()).toBe(path.join(cacheDir, "_npx"));
    } finally {
      if (previous === undefined) {
        delete process.env.NPM_CONFIG_CACHE;
      } else {
        process.env.NPM_CONFIG_CACHE = previous;
      }
    }
  });
});

describe("runDiskSelfHelp", () => {
  it("never throws and reports each lever individually", async () => {
    const cronDir = await makeTempDir("disk-selfhelp-");
    const storePath = path.join(cronDir, "jobs.json");
    const runsDir = path.join(cronDir, "runs");
    await fs.mkdir(runsDir);
    await fs.writeFile(
      path.join(runsDir, "job.jsonl"),
      `${Array.from({ length: 100 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(100) })).join("\n")}\n`,
    );
    const result = await runDiskSelfHelp({ nowMs: Date.now(), cronStorePath: storePath });
    expect(result.errors).toEqual([]);
    // maxBytes defaults are large; the log is small enough to survive — the
    // lever ran without error, which is what this asserts.
    expect(result.cronLogsPruned).toBeGreaterThanOrEqual(0);
    expect(typeof result.sessionsWalCheckpointed).toBe("boolean");
  });

  it("skips the cron sweep under vitest when no explicit store path is given", async () => {
    const result = await runDiskSelfHelp({ nowMs: Date.now() });
    expect(result.cronLogsPruned).toBe(0);
    expect(result.errors).toEqual([]);
  });

  it("prunes stale npx install trees as one of its levers", async () => {
    const npxDir = await makeTempDir("selfhelp-npx-");
    const nowMs = Date.parse("2026-08-17T12:00:00Z");
    const stale = path.join(npxDir, "ffff");
    await fs.mkdir(stale);
    await fs.writeFile(path.join(stale, "package.json"), '{"dependencies":{"pi-acp":"^1.0.0"}}');
    const old = new Date(nowMs - 60 * 24 * 60 * 60 * 1000);
    await fs.utimes(path.join(stale, "package.json"), old, old);
    await fs.utimes(stale, old, old);

    const result = await runDiskSelfHelp({ nowMs, npxDir });

    expect(result.npxTreesPruned).toBe(1);
    expect(result.npxBytesReclaimed).toBeGreaterThan(0);
    expect(result.errors).toEqual([]);
    await expect(fs.stat(stale)).rejects.toThrow();
  });

  it("leaves the real npx cache alone under vitest when no directory is given", async () => {
    const result = await runDiskSelfHelp({ nowMs: Date.now() });
    expect(result.npxTreesPruned).toBe(0);
    expect(result.npxBytesReclaimed).toBe(0);
  });
});

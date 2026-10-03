// The per-mount disk breakdown has two implementations with no import path
// between them: diskMountAttribution here, which resource_status, the disk
// pressure notices and the job alerts speak from, and diskMountBreakdowns in
// ui/src/monitors/system-resources.ts, which draws the Resources page. If they
// drift, the agent and the operator are shown different remainders for the
// same disk, which is the confusion #918 was filed about.
//
// Shaped after canon/agent-execution-kind.ui-parity.test.ts, including the
// computed path: the runtime's type-check must not follow an import out of the
// package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { diskMountAttribution, type DiskMountSample, type DiskUsageEntry } from "./resource-disk.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "monitors", "system-resources.ts");

type UiBreakdown = {
  mount: DiskMountSample;
  entries: DiskUsageEntry[];
  usedBytes: number;
  unattributedBytes: number;
  scanTruncated: boolean;
};

type UiModule = {
  diskMountBreakdowns: (
    mounts: readonly DiskMountSample[],
    attribution: readonly DiskUsageEntry[] | undefined,
  ) => UiBreakdown[];
};

let ui: UiModule;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
});

const GIB = 1024 ** 3;

function mount(mountPath: string, label: string, totalGib: number, freeGib: number): DiskMountSample {
  return {
    path: mountPath,
    label,
    totalBytes: totalGib * GIB,
    freeBytes: freeGib * GIB,
    fraction: (totalGib - freeGib) / totalGib,
  };
}

function entry(label: string, entryPath: string, gib: number, truncated = false): DiskUsageEntry {
  return { label, path: entryPath, bytes: gib * GIB, truncated };
}

// An unreadable row is always also truncated: the walk sets bytesTruncated from
// unreadable, and applyPrincipalHomesUsage clears both together. The UI keys on
// `truncated` alone, so the fixtures keep that invariant.
const CASES: Array<{ name: string; mounts: DiskMountSample[]; attribution: DiskUsageEntry[] | undefined }> = [
  {
    name: "one mount, complete rows",
    mounts: [mount("/data/state", "state", 100, 60)],
    attribution: [entry("sessions", "/data/state/agents", 10), entry("media", "/data/state/media", 5)],
  },
  {
    name: "the #918 shape: truncated rows and a large remainder",
    mounts: [mount("/data/state", "state", 30, 9)],
    attribution: [
      entry("workspaces", "/data/state/workspaces", 6, true),
      entry("tools", "/data/state/tools", 3.5, true),
      entry("sessions", "/data/state/agents", 2),
      {
        label: "runtime-principals",
        path: "/data/state/runtime-principals",
        bytes: 0,
        truncated: true,
        unreadable: true,
      },
    ],
  },
  {
    name: "longest prefix wins across two mounts",
    mounts: [mount("/data/state", "state", 100, 50), mount("/data/state/workspace", "workspace", 200, 100)],
    attribution: [
      entry("sessions", "/data/state/agents", 10),
      entry("workspace", "/data/state/workspace/projects", 30, true),
    ],
  },
  {
    name: "the folded other row and a stray path land on the first mount",
    mounts: [mount("/data/state", "state", 100, 40), mount("/home/node/.openclaw/workspace", "workspace", 50, 10)],
    attribution: [
      entry("other", "", 3),
      entry("stray", "/somewhere/else", 4),
      entry("workspace", "/home/node/.openclaw/workspace", 20),
    ],
  },
  {
    name: "attribution overshoots used",
    mounts: [mount("/data/state", "state", 100, 95)],
    attribution: [entry("sessions", "/data/state/agents", 40)],
  },
  {
    name: "Windows separators and trailing slashes",
    mounts: [mount("C:\\easy\\state\\", "state", 100, 50)],
    attribution: [entry("sessions", "C:\\easy\\state\\agents", 10)],
  },
  {
    name: "no attribution yet",
    mounts: [mount("/data/state", "state", 100, 70)],
    attribution: undefined,
  },
];

describe("the runtime's mount breakdown and the Resources page's agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(typeof ui.diskMountBreakdowns).toBe("function");
    expect(ui.diskMountBreakdowns([mount("/data/state", "state", 10, 5)], undefined)).toHaveLength(1);
  });

  it.each(CASES)("$name", ({ mounts, attribution }) => {
    const runtime = diskMountAttribution(mounts, attribution);
    const page = ui.diskMountBreakdowns(mounts, attribution);
    expect(runtime).toHaveLength(page.length);
    runtime.forEach((ours, index) => {
      const theirs = page[index];
      expect(ours.mount.path).toBe(theirs.mount.path);
      expect(ours.entries.map((row) => row.label)).toEqual(theirs.entries.map((row) => row.label));
      expect(ours.usedBytes).toBe(theirs.usedBytes);
      expect(ours.unmeasuredBytes).toBe(theirs.unattributedBytes);
      expect(ours.scanComplete).toBe(!theirs.scanTruncated);
    });
  });
});

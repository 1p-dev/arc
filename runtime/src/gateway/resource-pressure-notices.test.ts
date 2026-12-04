import { describe, expect, it, vi } from "vitest";
import type { GovernorPostureChangeEvent } from "../infra/resource-governor.js";
import type { ResourceDiskAlertEvent, ResourcePressureAlertEvent } from "../infra/resource-monitor.js";
import {
  formatDiskPressureNotice,
  formatGovernorNotice,
  formatPressureNotice,
  writeSafeModeCommandNotices,
} from "./resource-pressure-notices.js";

const GIB = 1024 ** 3;

describe("safe-mode command notices", () => {
  it("forwards the crash explanation to the responsible agent", () => {
    const append = vi.fn(() => ({ ok: true }));
    expect(
      writeSafeModeCommandNotices({
        append,
        status: {
          active: true,
          locked: false,
          cause: "probable-oom",
          sinceMs: 2000,
          expiresAtMs: 3000,
          probableOomBootsInWindow: 1,
          prevMarker: { atMs: 1000, state: "critical", fraction: 0.95 },
          responsibleCommands: [
            {
              sessionKey: "agent:coder:main",
              command: "pnpm check",
              processName: "compiler-worker",
              rssBytes: 900 * 1024 ** 2,
            },
          ],
        },
      }),
    ).toBe(1);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:coder:main",
        text: expect.stringContaining("Do not immediately run the same command again"),
      }),
    );
  });
});

function event(overrides: {
  kind: ResourcePressureAlertEvent["action"]["kind"];
  level?: ResourcePressureAlertEvent["action"]["level"];
}): ResourcePressureAlertEvent {
  return {
    action: {
      kind: overrides.kind,
      level: overrides.level ?? "high",
      tier: "normal",
      episodeId: 1,
    },
    snapshot: {
      v: 1,
      atMs: 1000,
      state: overrides.level ?? "high",
      sampleIntervalMs: 10_000,
      cgroupMode: "v2",
      memory: {
        currentBytes: 3.6 * GIB,
        workingSetBytes: 3.5 * GIB,
        limitBytes: 4 * GIB,
        fraction: 0.875,
      },
      cpu: { percent: 40, throttledPercent: 0, cpuLimit: 1 },
      activity: { activeTasks: 2, queuedTasks: 0 },
      topProcesses: [{ pid: 42, ppid: 1, name: "python3", rssBytes: 1.9 * GIB }],
      projectedMsToLimit: null,
    },
    openChatAtCritical: true,
  };
}

describe("formatPressureNotice", () => {
  it("formats a high notify with numbers, percent and top consumer", () => {
    const { text, severity } = formatPressureNotice(event({ kind: "notify", level: "high" }));
    expect(severity).toBe("warn");
    expect(text).toContain("3584 MiB of 4096 MiB (88%)");
    expect(text).toContain("python3");
  });

  it("formats critical as error severity", () => {
    const { severity } = formatPressureNotice(event({ kind: "notify", level: "critical" }));
    expect(severity).toBe("error");
  });

  it("formats elevated as info severity", () => {
    const { severity, text } = formatPressureNotice(event({ kind: "notify", level: "elevated" }));
    expect(severity).toBe("info");
    expect(text).toContain("elevated");
  });

  it("formats the open-chat action as an engagement notice", () => {
    const { text, severity } = formatPressureNotice(event({ kind: "open-chat", level: "critical" }));
    expect(severity).toBe("error");
    expect(text).toContain("Opening a chat");
  });

  it("formats recovery as an all-clear", () => {
    const { text, severity } = formatPressureNotice(event({ kind: "recovered", level: "ok" }));
    expect(severity).toBe("info");
    expect(text).toContain("cleared");
  });

  it("names the reclaimable file cache when the snapshot carries the breakdown", () => {
    const cached = event({ kind: "notify", level: "high" });
    cached.snapshot.memory.anonBytes = 3.4 * GIB;
    cached.snapshot.memory.fileBytes = 1.2 * GIB;
    const { text } = formatPressureNotice(cached);
    expect(text).toContain("3584 MiB of 4096 MiB (88%), plus 1229 MiB reclaimable file cache");
    // Old-marker snapshots without the breakdown stay on the plain line.
    const plain = formatPressureNotice(event({ kind: "notify", level: "high" }));
    expect(plain.text).not.toContain("reclaimable");
  });

  it("explains a trend-escalated alert with the projected time to the limit", () => {
    const trendEvent = event({ kind: "notify", level: "elevated" });
    trendEvent.snapshot.projectedMsToLimit = 3 * 60_000;
    const { text } = formatPressureNotice(trendEvent);
    expect(text).toContain("climbing fast");
    expect(text).toContain("roughly 3 min away");
    // A plain threshold alert (no short projection) stays as before.
    const flat = formatPressureNotice(event({ kind: "notify", level: "elevated" }));
    expect(flat.text).not.toContain("climbing fast");
  });
});

function diskEvent(overrides: {
  kind: ResourceDiskAlertEvent["action"]["kind"];
  level?: ResourceDiskAlertEvent["action"]["level"];
  selfHelpAtMs?: number;
  attribution?: Array<{ label: string; path: string; bytes: number; truncated: boolean; unreadable?: boolean }>;
}): ResourceDiskAlertEvent {
  const base = event({ kind: overrides.kind, level: overrides.level });
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      // Memory deliberately healthy: disk cards must never read memory state.
      state: "ok",
      disk: {
        state: overrides.level ?? "high",
        atMs: 900,
        fraction: 0.93,
        mounts: [
          {
            path: "/data/state",
            label: "state",
            totalBytes: 50 * GIB,
            freeBytes: 3.5 * GIB,
            fraction: 0.93,
          },
        ],
        attribution: overrides.attribution ?? [
          { label: "media", path: "/data/state/media", bytes: 21 * GIB, truncated: false },
          { label: "sessions", path: "/data/state/agents", bytes: 9 * GIB, truncated: true },
        ],
        ...(overrides.selfHelpAtMs ? { selfHelpAtMs: overrides.selfHelpAtMs } : {}),
      },
    },
  };
}

describe("formatDiskPressureNotice", () => {
  it("formats a high notify with usage, the attribution table, and the self-help note", () => {
    const { text, severity } = formatDiskPressureNotice(
      diskEvent({ kind: "notify", level: "high", selfHelpAtMs: 800 }),
    );
    expect(severity).toBe("warn");
    expect(text).toContain("93% used on the state mount");
    expect(text).toContain("3.5 GiB free of 50 GiB");
    expect(text).toContain("- media: 21 GiB");
    expect(text).toContain("automatic cleanup pass");
  });

  it("heads a partial scan as measured, floors truncated rows and states the remainder (#918)", () => {
    // 46.5 GiB used, 30 GiB in rows, and sessions cut short by the bounded walk.
    const { text } = formatDiskPressureNotice(diskEvent({ kind: "notify", level: "high" }));
    expect(text).not.toContain("Largest consumers:");
    expect(text).toContain("Largest measured (scan incomplete):");
    expect(text).toContain("- sessions: at least 9.0 GiB");
    expect(text).not.toContain("9.0 GiB+");
    expect(text).toContain(
      "17 GiB (35% of used) not measured. Confirm with a targeted du before acting on these figures.",
    );
  });

  it("names a folder the walk may not read as not measurable rather than 0 MiB", () => {
    const { text } = formatDiskPressureNotice(
      diskEvent({
        kind: "notify",
        level: "high",
        attribution: [
          { label: "media", path: "/data/state/media", bytes: 40 * GIB, truncated: false },
          {
            label: "runtime-principals",
            path: "/data/state/runtime-principals",
            bytes: 0,
            truncated: true,
            unreadable: true,
          },
        ],
      }),
    );
    expect(text).toContain("- runtime-principals: not measurable");
    expect(text).toContain("Largest measured (scan incomplete):");
  });

  it("keeps the consumers table for a complete scan that leaves little unmeasured", () => {
    const { text } = formatDiskPressureNotice(
      diskEvent({
        kind: "notify",
        level: "high",
        attribution: [
          { label: "media", path: "/data/state/media", bytes: 30 * GIB, truncated: false },
          { label: "sessions", path: "/data/state/agents", bytes: 14 * GIB, truncated: false },
        ],
      }),
    );
    expect(text).toContain("Largest consumers:\n- media: 30 GiB\n- sessions: 14 GiB");
    expect(text).not.toContain("not measured");
  });

  it("formats critical open-chat as an engagement error card", () => {
    const { text, severity } = formatDiskPressureNotice(diskEvent({ kind: "open-chat", level: "critical" }));
    expect(severity).toBe("error");
    expect(text).toContain("Disk critically full");
    expect(text).toContain("Background turns are paused");
    // "Requesting", never "opening": an older plugin may not perform the
    // engagement (the disk seam is feature-detected).
    expect(text).toContain("Requesting a resource-guard chat");
  });

  it("formats critical notify with the paused-turns notice", () => {
    const { text, severity } = formatDiskPressureNotice(diskEvent({ kind: "notify", level: "critical" }));
    expect(severity).toBe("error");
    expect(text).toContain("Disk critically full");
    expect(text).toContain("Background turns are paused");
  });

  it("stays honest when open-chat fired on persisted high, not critical", () => {
    const event = diskEvent({ kind: "open-chat", level: "high" });
    event.action.persistedHigh = true;
    const { text, severity } = formatDiskPressureNotice(event);
    expect(severity).toBe("warn");
    expect(text).toContain("Disk usage has stayed high");
    expect(text).not.toContain("critically full");
  });

  it("formats elevated as info without the attribution table noise", () => {
    const { text, severity } = formatDiskPressureNotice(diskEvent({ kind: "notify", level: "elevated" }));
    expect(severity).toBe("info");
    expect(text).toContain("elevated");
    expect(text).not.toContain("Largest consumers:");
  });

  it("formats recovery as an all-clear", () => {
    const { text, severity } = formatDiskPressureNotice(diskEvent({ kind: "recovered", level: "ok" }));
    expect(severity).toBe("info");
    expect(text).toContain("cleared");
  });

  it("degrades to usage unknown when the snapshot carries no disk section", () => {
    const bare = { ...diskEvent({ kind: "notify", level: "high" }) };
    delete (bare.snapshot as { disk?: unknown }).disk;
    const { text } = formatDiskPressureNotice(bare);
    expect(text).toContain("usage unknown");
  });
});

function governorEvent(overrides: Partial<GovernorPostureChangeEvent>): GovernorPostureChangeEvent {
  return {
    atMs: 1000,
    posture: "shed",
    previous: "conserve",
    pressureState: "high",
    mode: "enforce",
    stale: false,
    cause: "pressure",
    snapshot: event({ kind: "notify", level: "high" }).snapshot,
    restrictions: ["background lanes narrowed to 1", "new background spawns paused"],
    ...overrides,
  };
}

describe("formatGovernorNotice", () => {
  it("formats an enforce tighten with restrictions and percent", () => {
    const { text, severity } = formatGovernorNotice(governorEvent({}));
    expect(severity).toBe("warn");
    expect(text).toContain("restricting background work");
    expect(text).toContain("88%");
    expect(text).toContain("background lanes narrowed to 1");
  });

  it("formats halt as error severity", () => {
    const { severity } = formatGovernorNotice(governorEvent({ posture: "halt" }));
    expect(severity).toBe("error");
  });

  it("formats dark mode as observe-only info", () => {
    const { text, severity } = formatGovernorNotice(governorEvent({ mode: "dark" }));
    expect(severity).toBe("info");
    expect(text).toContain("observe mode");
    expect(text).toContain("No action taken");
  });

  it("formats release to normal, naming stale decay when that caused it", () => {
    const cleared = formatGovernorNotice(governorEvent({ posture: "normal", previous: "shed", pressureState: "ok" }));
    expect(cleared.severity).toBe("info");
    expect(cleared.text).toContain("restrictions lifted");
    expect(cleared.text).toContain("pressure cleared");

    const stale = formatGovernorNotice(
      governorEvent({ posture: "normal", previous: "shed", stale: true, cause: "stale" }),
    );
    expect(stale.text).toContain("stale");
  });

  it("does not claim restrictions were lifted after a dark-mode episode", () => {
    const { text } = formatGovernorNotice(governorEvent({ posture: "normal", previous: "shed", mode: "dark" }));
    expect(text).toContain("nothing was restricted");
    expect(text).not.toContain("restrictions lifted");
  });

  it("names the kill switch instead of claiming pressure cleared", () => {
    const { text } = formatGovernorNotice(governorEvent({ posture: "normal", previous: "halt", cause: "disabled" }));
    expect(text).toContain("disabled by config");
    expect(text).not.toContain("pressure cleared");
  });

  it("announces a safe-mode release honestly (never 'nothing was restricted')", () => {
    const { text, severity } = formatGovernorNotice(
      governorEvent({ cause: "safe-mode", posture: "normal", previous: "halt", mode: "dark" }),
    );
    expect(severity).toBe("info");
    expect(text).toContain("safe-mode hold released");
    expect(text).not.toContain("nothing was restricted");
    expect(text).not.toContain("pressure cleared");
  });

  it("announces safe mode as an error card without claiming live pressure", () => {
    const { text, severity } = formatGovernorNotice(
      governorEvent({ cause: "safe-mode", posture: "halt", previous: "normal", mode: "enforce" }),
    );
    expect(severity).toBe("error");
    expect(text).toContain("SAFE MODE");
    expect(text).toContain("auto-resume is held");
  });

  it("announces mid-stretch mode flips in both directions", () => {
    const enforcing = formatGovernorNotice(governorEvent({ cause: "mode-change" }));
    expect(enforcing.severity).toBe("warn");
    expect(enforcing.text).toContain("ENFORCING");

    const observing = formatGovernorNotice(governorEvent({ cause: "mode-change", mode: "dark" }));
    expect(observing.severity).toBe("info");
    expect(observing.text).toContain("observe mode");
  });
});

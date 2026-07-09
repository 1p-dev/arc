import { describe, expect, it } from "vitest";
import type { ResourcePressureAlertEvent } from "../infra/resource-monitor.js";
import { formatPressureNotice } from "./resource-pressure-notices.js";

const GIB = 1024 ** 3;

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
    const { text, severity } = formatPressureNotice(
      event({ kind: "open-chat", level: "critical" }),
    );
    expect(severity).toBe("error");
    expect(text).toContain("Opening a chat");
  });

  it("formats recovery as an all-clear", () => {
    const { text, severity } = formatPressureNotice(event({ kind: "recovered", level: "ok" }));
    expect(severity).toBe("info");
    expect(text).toContain("cleared");
  });
});

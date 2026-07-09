import { describe, expect, it } from "vitest";
import type { GovernorPostureChangeEvent } from "../infra/resource-governor.js";
import type { ResourcePressureAlertEvent } from "../infra/resource-monitor.js";
import { formatGovernorNotice, formatPressureNotice } from "./resource-pressure-notices.js";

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
    const cleared = formatGovernorNotice(
      governorEvent({ posture: "normal", previous: "shed", pressureState: "ok" }),
    );
    expect(cleared.severity).toBe("info");
    expect(cleared.text).toContain("restrictions lifted");
    expect(cleared.text).toContain("pressure cleared");

    const stale = formatGovernorNotice(
      governorEvent({ posture: "normal", previous: "shed", stale: true, cause: "stale" }),
    );
    expect(stale.text).toContain("stale");
  });

  it("does not claim restrictions were lifted after a dark-mode episode", () => {
    const { text } = formatGovernorNotice(
      governorEvent({ posture: "normal", previous: "shed", mode: "dark" }),
    );
    expect(text).toContain("nothing was restricted");
    expect(text).not.toContain("restrictions lifted");
  });

  it("names the kill switch instead of claiming pressure cleared", () => {
    const { text } = formatGovernorNotice(
      governorEvent({ posture: "normal", previous: "halt", cause: "disabled" }),
    );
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

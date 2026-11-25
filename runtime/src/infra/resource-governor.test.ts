import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { configureTurnBudget, resetTurnBudgetForTests } from "../process/turn-budget.js";
import {
  checkGovernor,
  getGovernorPosture,
  getResourceGovernorStatus,
  governLaneWidth,
  onGovernorPostureChange,
  resetResourceGovernorForTests,
  resolveGovernorConfig,
  startResourceGovernor,
  type GovernorPostureChangeEvent,
  type ResourceGovernor,
} from "./resource-governor.js";
import {
  resetResourceMonitorForTests,
  setResourceMonitorSnapshotForTests,
  type ResourceSnapshot,
} from "./resource-monitor.js";
import type { PressureState } from "./resource-pressure.js";

const GIB = 1024 ** 3;

function snapshot(state: PressureState, overrides?: Partial<ResourceSnapshot>): ResourceSnapshot {
  return {
    v: 1,
    atMs: Date.now(),
    state,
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
    topProcesses: [],
    projectedMsToLimit: null,
    ...overrides,
  };
}

function cfg(governor?: { enabled?: boolean; mode?: "dark" | "enforce" }): PlayerOneConfig {
  return { resources: { governor } } as unknown as PlayerOneConfig;
}

let governor: ResourceGovernor | null = null;

function start(governorCfg?: { enabled?: boolean; mode?: "dark" | "enforce" }): ResourceGovernor {
  governor = startResourceGovernor({ cfg: cfg(governorCfg) });
  return governor;
}

afterEach(() => {
  governor?.stop();
  governor = null;
  resetResourceGovernorForTests();
  resetResourceMonitorForTests();
});

describe("resolveGovernorConfig", () => {
  it("defaults to enabled enforce mode", () => {
    expect(resolveGovernorConfig(undefined)).toEqual({ enabled: true, mode: "enforce" });
    expect(resolveGovernorConfig(cfg())).toEqual({ enabled: true, mode: "enforce" });
  });

  it("reads the kill switch and enforce mode", () => {
    expect(resolveGovernorConfig(cfg({ enabled: false }))).toEqual({
      enabled: false,
      mode: "enforce",
    });
    expect(resolveGovernorConfig(cfg({ mode: "enforce" }))).toEqual({
      enabled: true,
      mode: "enforce",
    });
  });
});

describe("fail-open posture", () => {
  it("is normal (allowing) when the governor was never started", () => {
    setResourceMonitorSnapshotForTests(snapshot("critical"));
    expect(getGovernorPosture().posture).toBe("normal");
    expect(checkGovernor("subagent-spawn").allow).toBe(true);
  });

  it("is normal when the snapshot is missing", () => {
    start({ mode: "enforce" });
    expect(getGovernorPosture().posture).toBe("normal");
    expect(checkGovernor("job-claim").allow).toBe(true);
  });

  it("decays to normal when the snapshot goes stale, even at critical", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("critical", { atMs: Date.now() - 5 * 60_000 }));
    const posture = getGovernorPosture();
    expect(posture.posture).toBe("normal");
    expect(posture.stale).toBe(true);
    expect(checkGovernor("subagent-spawn").allow).toBe(true);
    expect(governLaneWidth("subagent", 8)).toBe(8);
  });

  it("is normal when the kill switch is off", () => {
    start({ enabled: false, mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("critical"));
    expect(getGovernorPosture().posture).toBe("normal");
    expect(checkGovernor("job-claim").allow).toBe(true);
  });
});

describe("posture mapping", () => {
  it("maps pressure states to postures", () => {
    start({ mode: "enforce" });
    for (const [state, posture] of [
      ["ok", "normal"],
      ["elevated", "conserve"],
      ["high", "shed"],
      ["critical", "halt"],
    ] as const) {
      setResourceMonitorSnapshotForTests(snapshot(state));
      expect(getGovernorPosture().posture).toBe(posture);
    }
  });

  it("rides the worse of memory and CPU (#223): the Zoe storm profile postures shed", () => {
    start({ mode: "enforce" });
    // The incident shape: memory fine, CPU starved. Before #223 this
    // classified "ok"/normal for the whole storm.
    setResourceMonitorSnapshotForTests(
      snapshot("ok", {
        memory: { currentBytes: 1 * GIB, workingSetBytes: 1 * GIB, limitBytes: 4 * GIB, fraction: 0.25 },
        cpu: { percent: 94, throttledPercent: 72, cpuLimit: 1, state: "high" },
      }),
    );
    const result = getGovernorPosture();
    expect(result.posture).toBe("shed");
    expect(result.pressureState).toBe("high");
    // Denials must state the true cause with CPU wording, not healthy
    // memory numbers.
    const decision = checkGovernor("subagent-spawn");
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("cpu high");
    expect(decision.reason).toContain("throttled 72%");
    // Memory still outranks CPU when it is the worse signal.
    setResourceMonitorSnapshotForTests(
      snapshot("critical", { cpu: { percent: 94, throttledPercent: 72, cpuLimit: 1, state: "high" } }),
    );
    expect(getGovernorPosture().posture).toBe("halt");
    expect(checkGovernor("subagent-spawn").reason).toContain("memory critical");
  });
});

describe("dark mode", () => {
  it("computes wouldDeny but always allows", () => {
    start({ mode: "dark" });
    setResourceMonitorSnapshotForTests(snapshot("high"));
    const decision = checkGovernor("subagent-spawn");
    expect(decision.allow).toBe(true);
    expect(decision.wouldDeny).toBe(true);
    expect(decision.mode).toBe("dark");
  });

  it("never narrows lanes", () => {
    start({ mode: "dark" });
    setResourceMonitorSnapshotForTests(snapshot("critical"));
    expect(governLaneWidth("subagent", 8)).toBe(8);
  });

  it("counts restricted decisions for the status surface", () => {
    start({ mode: "dark" });
    setResourceMonitorSnapshotForTests(snapshot("high"));
    checkGovernor("subagent-spawn");
    checkGovernor("subagent-spawn");
    const status = getResourceGovernorStatus();
    expect(status.decisions["subagent-spawn"]).toBe(2);
  });

  it("observes would-pace decisions without changing behaviour", () => {
    start({ mode: "dark" });
    setResourceMonitorSnapshotForTests(snapshot("elevated"));
    const first = checkGovernor("worker-pacing");
    expect(first.allow).toBe(true);
    expect(first.wouldDeny).toBe(false);
    const second = checkGovernor("worker-pacing");
    // Within the pacing window: observable as would-deny, still allowed.
    expect(second.allow).toBe(true);
    expect(second.wouldDeny).toBe(true);
    expect(getResourceGovernorStatus().decisions["worker-pacing"]).toBe(1);
  });
});

describe("enforce mode", () => {
  it("denies spawns, claims and resumes at shed with a self-contained reason", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("high"));
    for (const choke of ["subagent-spawn", "job-claim", "job-resume"] as const) {
      const decision = checkGovernor(choke);
      expect(decision.allow).toBe(false);
      expect(decision.wouldDeny).toBe(true);
      // Reason must carry numbers AND survive as Error.message alone.
      expect(decision.reason).toContain("memory high");
      expect(decision.reason).toContain("3584 MiB of 4096 MiB");
    }
    expect(checkGovernor("cron").allow).toBe(false);
  });

  it("allows spawns and claims at conserve (only pacing applies)", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("elevated"));
    expect(checkGovernor("subagent-spawn").allow).toBe(true);
    expect(checkGovernor("job-claim").allow).toBe(true);
    expect(checkGovernor("cron").allow).toBe(true);
  });

  it("paces worker spawns at conserve", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("elevated"));
    const first = checkGovernor("worker-pacing");
    expect(first.allow).toBe(true);
    const second = checkGovernor("worker-pacing");
    expect(second.allow).toBe(false);
    expect(second.retryAfterMs).toBeGreaterThan(0);
    expect(second.reason).toContain("pacing worker spawns");
  });

  it("hard-denies worker spawns at shed instead of burning the pacing slot", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("high"));
    const decision = checkGovernor("worker-pacing");
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("pausing new worker spawns");
  });

  it("narrows governed lanes and leaves the rest alone", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("elevated"));
    expect(governLaneWidth("subagent", 8)).toBe(4);
    expect(governLaneWidth("cron", 4)).toBe(2);
    expect(governLaneWidth("engram", 2)).toBe(1);
    expect(governLaneWidth("a2a-open", 4)).toBe(2);
    expect(governLaneWidth("main", 4)).toBe(4);
    expect(governLaneWidth("nested", 1)).toBe(1);
    expect(governLaneWidth("session:agent:main:main", 1)).toBe(1);

    setResourceMonitorSnapshotForTests(snapshot("high"));
    expect(governLaneWidth("subagent", 8)).toBe(1);
    setResourceMonitorSnapshotForTests(snapshot("critical"));
    expect(governLaneWidth("subagent", 8)).toBe(1);
    // Width-1 lanes are never narrowed to 0.
    expect(governLaneWidth("cron", 1)).toBe(1);
  });

  it("narrows the opened-up subagent lane from the one limit's background share, not its nominal width", () => {
    configureTurnBudget({
      budget: 12,
      reservedInteractive: 2,
      reservedOperator: 2,
      mode: "global",
      operatorFirst: true,
    });
    try {
      start({ mode: "enforce" });
      setResourceMonitorSnapshotForTests(snapshot("elevated"));
      // 12 less 2 for the operator and 2 for chat leaves 8 background; conserve halves it.
      expect(governLaneWidth("subagent", 1024)).toBe(4);
      setResourceMonitorSnapshotForTests(snapshot("high"));
      expect(governLaneWidth("subagent", 1024)).toBe(1);
    } finally {
      resetTurnBudgetForTests();
    }
  });
});

describe("resource-guard exemption", () => {
  it("exempts the guard chat by idempotency key and session key shape at halt", () => {
    start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("critical"));
    expect(checkGovernor("subagent-spawn", { idempotencyKey: "resource-pressure-guard-abc123" }).allow).toBe(true);
    expect(checkGovernor("subagent-spawn", { sessionKey: "agent:main:aa:pressure-m3x9k2" }).allow).toBe(true);
    expect(
      checkGovernor("subagent-spawn", {
        requesterSessionKey: "agent:main:aa:pressure-m3x9k2",
      }).allow,
    ).toBe(true);
    // A non-guard spawn at halt is still denied.
    expect(checkGovernor("subagent-spawn", { sessionKey: "agent:main:subagent:job-1" }).allow).toBe(false);
  });
});

describe("posture change events", () => {
  it("emits transitions with restrictions and resets decision counters", () => {
    const events: GovernorPostureChangeEvent[] = [];
    const unsubscribe = onGovernorPostureChange((event) => events.push(event));
    const running = start({ mode: "enforce" });

    setResourceMonitorSnapshotForTests(snapshot("high"));
    running.updateConfig(cfg({ mode: "enforce" }));
    expect(events).toHaveLength(1);
    expect(events[0]?.posture).toBe("shed");
    expect(events[0]?.previous).toBe("normal");
    expect(events[0]?.cause).toBe("pressure");
    expect(events[0]?.restrictions.length).toBeGreaterThan(0);

    checkGovernor("job-claim");
    expect(getResourceGovernorStatus().decisions["job-claim"]).toBe(1);

    setResourceMonitorSnapshotForTests(snapshot("ok"));
    running.updateConfig(cfg({ mode: "enforce" }));
    expect(events).toHaveLength(2);
    expect(events[1]?.posture).toBe("normal");
    // Counters reset per posture stretch.
    expect(getResourceGovernorStatus().decisions["job-claim"]).toBeUndefined();
    unsubscribe();
  });

  it("returns to normal when the kill switch flips off mid-episode", () => {
    const events: GovernorPostureChangeEvent[] = [];
    const unsubscribe = onGovernorPostureChange((event) => events.push(event));
    const running = start({ mode: "enforce" });
    setResourceMonitorSnapshotForTests(snapshot("critical"));
    running.updateConfig(cfg({ mode: "enforce" }));
    expect(events.at(-1)?.posture).toBe("halt");

    running.updateConfig(cfg({ enabled: false, mode: "enforce" }));
    expect(events.at(-1)?.posture).toBe("normal");
    expect(events.at(-1)?.cause).toBe("disabled");
    expect(checkGovernor("subagent-spawn").allow).toBe(true);
    unsubscribe();
  });

  it("makes a dark->enforce flip mid-stretch visible and resets counters", () => {
    const events: GovernorPostureChangeEvent[] = [];
    const unsubscribe = onGovernorPostureChange((event) => events.push(event));
    const running = start({ mode: "dark" });
    setResourceMonitorSnapshotForTests(snapshot("high"));
    running.updateConfig(cfg({ mode: "dark" }));
    expect(events.at(-1)?.posture).toBe("shed");
    expect(events.at(-1)?.mode).toBe("dark");

    checkGovernor("job-claim");
    expect(getResourceGovernorStatus().decisions["job-claim"]).toBe(1);

    running.updateConfig(cfg({ mode: "enforce" }));
    expect(events.at(-1)?.cause).toBe("mode-change");
    expect(events.at(-1)?.mode).toBe("enforce");
    expect(events.at(-1)?.posture).toBe("shed");
    // Counters reset: post-flip denials are counted (and recorded) as
    // enforced, not inherited from the dark stretch.
    expect(getResourceGovernorStatus().decisions["job-claim"]).toBeUndefined();
    expect(checkGovernor("job-claim").allow).toBe(false);
    unsubscribe();
  });
});

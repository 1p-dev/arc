import { afterEach, describe, expect, it, vi } from "vitest";
import { agyQuotaGroupForModel, parseAgyUsageJson } from "../../../extensions/google-antigravity/antigravity-quota.js";
import { resetComputerCliForTests } from "../../acp/harness-client/computer-cli.js";
import { resetWindowsCliForTests } from "../../acp/harness-client/place/sidekick-windows-place.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../../acp/harness-client/transport.js";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/antigravity.js";
import { SIDEKICK_PROCESS_STREAM_CAP, SIDEKICK_PROCESS_STREAM_VERBS } from "../../infra/sidekick-process-stream.js";
import {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  MACHINE_QUOTA_FRESH_MS,
  MACHINE_QUOTA_HOLD_MAX_AGE_MS,
  MACHINE_QUOTA_ON_DEMAND_FLOOR_MS,
  MACHINE_QUOTA_POLL_INTERVAL_MS,
  MACHINE_QUOTA_STALE_DISPLAY_MS,
  buildMachineQuotaSnapshot,
  evaluateMachineQuotaStartHold,
  readMachineQuotaReading,
  resetMachineQuotaCacheForTests,
  setCachedMachineQuotaEntry,
} from "./machine-quota-store.js";
import {
  type MachineQuotaRunnerDeps,
  machineQuotaSpent,
  notifyMachineQuotaLimitError,
  refreshHarnessMachineQuotas,
  refreshMachineQuota,
  resetMachineQuotaRunnerForTests,
} from "./machine-quota.js";
import {
  buildHarnessMachinesSummary,
  recordMachineQuotaExhausted,
  registerMachineQuotaExhaustedListener,
  resetMachineFreshnessForTests,
} from "./machine-sessions.js";

const NOW = Date.parse("2026-12-14T22:00:00Z");

const SAMPLE_USAGE_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.55,
              reset_time: "2026-12-20T08:39:45Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.08,
              reset_time: "2026-12-15T00:45:16Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9 },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
});

function fakeChannel(stdoutText: string, exitCode = 0, stderrText = ""): AcpChannel {
  const bytes = new TextEncoder().encode(stdoutText);
  return {
    stdin: new WritableStream(),
    stdout: new ReadableStream({
      start(controller) {
        if (bytes.byteLength > 0) {
          controller.enqueue(bytes);
        }
        controller.close();
      },
    }),
    stop: async () => {},
    exited: Promise.resolve(exitCode),
    stderrTail: () => stderrText,
  };
}

function makeRunnerDeps(params: {
  nodeId: string;
  platform: "linux" | "win32";
  connId?: string;
  now: () => number;
  onOpen: (launch: AcpLaunch) => Promise<AcpChannel> | AcpChannel;
}): MachineQuotaRunnerDeps {
  const transport: AcpTransport = {
    open: async (launch) => await params.onOpen(launch),
  };
  const node = {
    nodeId: params.nodeId,
    connId: params.connId ?? "conn-1",
    displayName: params.platform === "win32" ? "win-pc" : "wsl-pc",
    platform: params.platform,
    caps: ["sidekick.mode:full-access", SIDEKICK_PROCESS_STREAM_CAP],
    commands: [...SIDEKICK_PROCESS_STREAM_VERBS],
  };
  return {
    computer: {
      transport: () => transport,
      facts: () => ({
        connected: true,
        platform: params.platform,
        connection: node.connId,
        displayName: node.displayName,
        relay: true,
      }),
      publicEndpoints: () => undefined,
    },
    getNode: (id) => (id === params.nodeId ? node : undefined),
    listConnectedNodes: () => [node],
    definitionOf: (h) => (h === "antigravity" ? ANTIGRAVITY_HARNESS : undefined),
    parseOutput: (_h, stdout) => parseAgyUsageJson(stdout),
    now: params.now,
  };
}

afterEach(() => {
  resetMachineQuotaCacheForTests();
  resetMachineQuotaRunnerForTests();
  resetComputerCliForTests();
  resetWindowsCliForTests();
});

describe("machine quota start-hold evaluation (T-1214)", () => {
  it("holds new Gemini starts at or below 10% remaining on 5h or weekly with plain-word refusal, while allowing healthy Claude/GPT starts", () => {
    const groups = parseAgyUsageJson(SAMPLE_USAGE_JSON)!;
    setCachedMachineQuotaEntry("antigravity", "node-wsl", {
      status: "ok",
      observedAt: NOW - 60_000,
      readAt: NOW - 60_000,
      nextRefreshAt: NOW + 4 * 60_000,
      groups,
    });

    const geminiHold = evaluateMachineQuotaStartHold({
      harness: "antigravity",
      displayName: "Antigravity CLI",
      nodeId: "node-wsl",
      computerName: "studio-wsl",
      pinnedModel: "antigravity/gemini-4-neon",
      thresholdPercent: 10,
      now: NOW,
      selectGroup: agyQuotaGroupForModel,
    });
    expect(geminiHold.held).toBe(true);
    if (geminiHold.held) {
      expect(geminiHold.remainingPercent).toBe(8);
      expect(geminiHold.windowLabel).toBe("5-hour");
      expect(geminiHold.message).toBe(
        "Antigravity CLI was not started: the Gemini 5-hour quota on studio-wsl has 8% left. " +
          "New chats on Gemini models can't start until 2026-12-15T00:45:16.000Z. " +
          "To start sooner, lower Quota hold in Admin > Harnesses.",
      );
      expect(geminiHold).not.toHaveProperty("namedMessage");
    }

    const claudeHold = evaluateMachineQuotaStartHold({
      harness: "antigravity",
      displayName: "Antigravity CLI",
      nodeId: "node-wsl",
      computerName: "studio-wsl",
      pinnedModel: "antigravity/claude-opus-5-5",
      thresholdPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
      now: NOW,
      selectGroup: agyQuotaGroupForModel,
    });
    expect(claudeHold.held).toBe(false);

    // The product default is 3% left: the same 8% Gemini group starts.
    expect(DEFAULT_MACHINE_QUOTA_HOLD_PERCENT).toBe(3);
    const atDefault = evaluateMachineQuotaStartHold({
      harness: "antigravity",
      displayName: "Antigravity CLI",
      nodeId: "node-wsl",
      computerName: "studio-wsl",
      pinnedModel: "antigravity/gemini-4-neon",
      thresholdPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
      now: NOW,
      selectGroup: agyQuotaGroupForModel,
    });
    expect(atDefault.held).toBe(false);
  });

  it("fails open when threshold is 0 (operator override), when reading is stale (>15m), past reset, or not_reported", () => {
    const groups = parseAgyUsageJson(SAMPLE_USAGE_JSON)!;
    setCachedMachineQuotaEntry("antigravity", "node-wsl", {
      status: "ok",
      observedAt: NOW - 60_000,
      readAt: NOW - 60_000,
      nextRefreshAt: NOW + 4 * 60_000,
      groups,
    });

    // Operator disabled hold (quotaHoldPercent = 0)
    expect(
      evaluateMachineQuotaStartHold({
        harness: "antigravity",
        displayName: "Antigravity CLI",
        nodeId: "node-wsl",
        computerName: "studio-wsl",
        thresholdPercent: 0,
        now: NOW,
        selectGroup: agyQuotaGroupForModel,
      }).held,
    ).toBe(false);

    // Stale (>15 min) fails open
    expect(
      evaluateMachineQuotaStartHold({
        harness: "antigravity",
        displayName: "Antigravity CLI",
        nodeId: "node-wsl",
        computerName: "studio-wsl",
        thresholdPercent: 10,
        now: NOW + MACHINE_QUOTA_HOLD_MAX_AGE_MS,
        selectGroup: agyQuotaGroupForModel,
      }).held,
    ).toBe(false);

    // Past reset time fails open
    const afterReset = Date.parse("2026-12-15T01:00:00Z");
    setCachedMachineQuotaEntry("antigravity", "node-wsl", {
      status: "ok",
      observedAt: afterReset - 60_000,
      readAt: afterReset - 60_000,
      nextRefreshAt: afterReset + 4 * 60_000,
      groups,
    });
    expect(
      evaluateMachineQuotaStartHold({
        harness: "antigravity",
        displayName: "Antigravity CLI",
        nodeId: "node-wsl",
        computerName: "studio-wsl",
        thresholdPercent: 10,
        now: afterReset,
        selectGroup: agyQuotaGroupForModel,
      }).held,
    ).toBe(false);

    // not_reported fails open
    setCachedMachineQuotaEntry("antigravity", "node-old", {
      status: "not_reported",
      reason: "unsupported_version",
      observedAt: NOW,
      nextRefreshAt: NOW + 15 * 60_000,
      groups: [],
    });
    expect(
      evaluateMachineQuotaStartHold({
        harness: "antigravity",
        displayName: "Antigravity CLI",
        nodeId: "node-old",
        computerName: "old-pc",
        thresholdPercent: 10,
        now: NOW,
        selectGroup: agyQuotaGroupForModel,
      }).held,
    ).toBe(false);
  });

  it("marks readings stale past 5m and drops them from usage display past 30m", () => {
    const groups = parseAgyUsageJson(SAMPLE_USAGE_JSON)!;
    setCachedMachineQuotaEntry("antigravity", "node-wsl", {
      status: "ok",
      observedAt: NOW,
      readAt: NOW,
      nextRefreshAt: NOW + MACHINE_QUOTA_FRESH_MS,
      groups,
    });

    expect(readMachineQuotaReading("antigravity", "node-wsl", NOW + 60_000)?.stale).toBe(false);
    expect(readMachineQuotaReading("antigravity", "node-wsl", NOW + MACHINE_QUOTA_FRESH_MS + 1)?.stale).toBe(true);
    expect(readMachineQuotaReading("antigravity", "node-wsl", NOW + MACHINE_QUOTA_STALE_DISPLAY_MS + 1)?.status).toBe(
      "not_reported",
    );
  });
});

describe("refreshMachineQuota over Sidekick places (T-1214)", () => {
  it("runs agy usage --json on POSIX without Windows env, caches read time, and enforces 60s on-demand floor", async () => {
    let clock = NOW;
    const launches: AcpLaunch[] = [];
    const deps = makeRunnerDeps({
      nodeId: "node-wsl",
      platform: "linux",
      now: () => clock,
      onOpen: (launch) => {
        launches.push(launch);
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });

    const first = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    expect(first.refreshed).toBe(true);
    expect(first.throttled).toBe(false);
    expect(first.entry.status).toBe("ok");
    expect(first.entry.readAt).toBe(NOW);

    const usageCall = launches.find((l) => l.command === "/home/test/.local/bin/agy");
    expect(usageCall?.args).toEqual(["usage", "--json"]);
    // Its own updater off on every start (`spawnEnv`), and nothing of Windows's.
    expect(usageCall?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });

    // Within 60s floor: throttled, no extra process opened.
    clock = NOW + 30_000;
    const second = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    expect(second.refreshed).toBe(false);
    expect(second.throttled).toBe(true);
    expect(launches.filter((l) => l.command === "/home/test/.local/bin/agy")).toHaveLength(1);

    // Past 60s floor: runs again.
    clock = NOW + MACHINE_QUOTA_ON_DEMAND_FLOOR_MS + 1;
    const third = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    expect(third.refreshed).toBe(true);
    expect(launches.filter((l) => l.command === "/home/test/.local/bin/agy")).toHaveLength(2);
  });

  it("passes AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 on Windows Sidekick places", async () => {
    const launches: AcpLaunch[] = [];
    const deps = makeRunnerDeps({
      nodeId: "node-win",
      platform: "win32",
      now: () => NOW,
      onOpen: (launch) => {
        launches.push(launch);
        if (launch.command.endsWith("where.exe")) {
          return fakeChannel("C:\\Program Files\\nodejs\\node.exe\r\n");
        }
        if (launch.command.endsWith("node.exe")) {
          return fakeChannel("C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe");
        }
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });

    const outcome = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-win", force: true, deps });
    expect(outcome.entry.status).toBe("ok");
    const agyCall = launches.find((l) => l.command.endsWith("agy.exe"));
    expect(agyCall?.args).toEqual(["usage", "--json"]);
    expect(agyCall?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" });

    // Safety boundary (D-1215): storeId: "desktop" is forbidden and never spawns agy.exe.
    const desktopOutcome = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-win",
      storeId: "desktop",
      force: true,
      deps,
    });
    expect(desktopOutcome.refreshed).toBe(false);
    expect(desktopOutcome.entry.status).toBe("not_reported");
    const agyCalls = launches.filter((l) => l.command.endsWith("agy.exe"));
    expect(agyCalls).toHaveLength(1);
  });

  it("refreshes quota once on a limit error per outage window and respects the 60s floor", async () => {
    resetMachineFreshnessForTests();
    let clock = NOW;
    const launches: AcpLaunch[] = [];
    const deps = makeRunnerDeps({
      nodeId: "node-limit",
      platform: "linux",
      now: () => clock,
      onOpen: (launch) => {
        launches.push(launch);
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });
    const unsubscribe = registerMachineQuotaExhaustedListener(({ provider, nodeId }) => {
      notifyMachineQuotaLimitError({ provider, nodeId, deps });
    });
    try {
      const first = recordMachineQuotaExhausted({
        provider: "google-antigravity",
        nodeId: "node-limit",
        until: NOW + 3_600_000,
        now: clock,
      });
      expect(first.shouldNotifyAssigner).toBe(true);
      await vi.waitFor(() => expect(launches.filter((l) => l.command === "/home/test/.local/bin/agy")).toHaveLength(1));

      // Duplicate limit error in the same outage window does not re-trigger.
      const dup = recordMachineQuotaExhausted({
        provider: "google-antigravity",
        nodeId: "node-limit",
        until: NOW + 3_600_000,
        now: clock + 5_000,
      });
      expect(dup.shouldNotifyAssigner).toBe(false);

      // Even a distinct outage window within 60s is bounded by the on-demand floor.
      clock = NOW + 30_000;
      const soon = recordMachineQuotaExhausted({
        provider: "google-antigravity",
        nodeId: "node-limit",
        until: NOW + 7_200_000,
        now: clock,
      });
      expect(soon.shouldNotifyAssigner).toBe(true);
      await Promise.resolve();
      expect(launches.filter((l) => l.command === "/home/test/.local/bin/agy")).toHaveLength(1);
    } finally {
      unsubscribe();
      resetMachineFreshnessForTests();
    }
  });

  it.each([
    [
      "used up, until its reset",
      SAMPLE_USAGE_JSON.replace(/"remaining_fraction":\s*[\d.]+/u, '"remaining_fraction":0'),
      "spent",
    ],
    ["not used up", SAMPLE_USAGE_JSON.replace(/"remaining_fraction":\s*[\d.]+/gu, '"remaining_fraction":0.5'), "left"],
    ["unread when the command answers nothing", "", "unread"],
  ])("says whether a sign-in's quota is %s", async (_name, answer, state) => {
    const deps = makeRunnerDeps({
      nodeId: "node-spent",
      platform: "linux",
      now: () => NOW,
      onOpen: (launch) =>
        launch.command === "/bin/sh" ? fakeChannel("/home/test/.local/bin/agy") : fakeChannel(answer),
    });
    expect(await machineQuotaSpent({ provider: "google-antigravity", nodeId: "node-spent" }, deps)).toMatchObject({
      state,
    });
  });

  it("answers unread when throttled on a cached read with quota left, and keeps spent when already spent", async () => {
    let clock = NOW;
    let usageRuns = 0;
    let answer = SAMPLE_USAGE_JSON.replace(/"remaining_fraction":\s*[\d.]+/gu, '"remaining_fraction":0.5');
    const deps = makeRunnerDeps({
      nodeId: "node-throttled-spent",
      platform: "linux",
      now: () => clock,
      onOpen: (launch) => {
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        usageRuns += 1;
        return fakeChannel(answer);
      },
    });

    // Fresh read shows quota left: a mid-turn limit within 60 s is throttled and must answer unread.
    expect(await machineQuotaSpent({ provider: "google-antigravity", nodeId: "node-throttled-spent" }, deps)).toEqual({
      state: "left",
    });
    clock = NOW + 30_000;
    expect(await machineQuotaSpent({ provider: "google-antigravity", nodeId: "node-throttled-spent" }, deps)).toEqual({
      state: "unread",
    });
    expect(usageRuns).toBe(1);

    // Past the 60 s floor, a read that shows quota spent stays spent even when throttled again.
    clock = NOW + MACHINE_QUOTA_ON_DEMAND_FLOOR_MS + 1;
    answer = SAMPLE_USAGE_JSON.replace(/"remaining_fraction":\s*[\d.]+/u, '"remaining_fraction":0');
    const spent = await machineQuotaSpent({ provider: "google-antigravity", nodeId: "node-throttled-spent" }, deps);
    expect(spent).toEqual({ state: "spent", resetAt: Date.parse("2026-12-20T08:39:45Z") });
    clock += 10_000;
    expect(await machineQuotaSpent({ provider: "google-antigravity", nodeId: "node-throttled-spent" }, deps)).toEqual(
      spent,
    );
    expect(usageRuns).toBe(2);
  });

  it("records not_reported on agy < 1.5.30 (unknown subcommand) and changes nothing else", async () => {
    const deps = makeRunnerDeps({
      nodeId: "node-old",
      platform: "linux",
      now: () => NOW,
      onOpen: (launch) => {
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        return fakeChannel("", 2, "error: unknown command 'usage'");
      },
    });

    const outcome = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-old", force: true, deps });
    expect(outcome.entry.status).toBe("not_reported");
    expect(outcome.entry.reason).toBe("unsupported_version");

    const snap = buildMachineQuotaSnapshot({
      harness: "antigravity",
      nodeId: "node-old",
      online: true,
      thresholdPercent: 10,
      now: NOW,
    });
    expect(snap.status).toBe("not_reported");
    expect(snap.reason).toBe("unsupported_version");
    expect(snap.groups).toEqual([]);
  });

  it("coalesces concurrent single-flight refreshes for the same machine", async () => {
    let usageRuns = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = makeRunnerDeps({
      nodeId: "node-sf",
      platform: "linux",
      now: () => NOW,
      onOpen: async (launch) => {
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        usageRuns += 1;
        await gate;
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });

    const p1 = refreshMachineQuota({ harness: "antigravity", nodeId: "node-sf", force: true, deps });
    const p2 = refreshMachineQuota({ harness: "antigravity", nodeId: "node-sf", force: true, deps });
    await vi.waitFor(() => expect(usageRuns).toBe(1));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.entry.status).toBe("ok");
    expect(r2.entry.status).toBe("ok");
    expect(usageRuns).toBe(1);
  });

  it("enforces the 60s floor and single-flight per (harness, nodeId) even across different storeIds (P1)", async () => {
    let clock = NOW;
    let usageRuns = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = makeRunnerDeps({
      nodeId: "node-p1",
      platform: "linux",
      now: () => clock,
      onOpen: async (launch) => {
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        usageRuns += 1;
        await gate;
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });

    // Parallel calls with different storeIds share one in-flight run.
    const pA = refreshMachineQuota({ harness: "antigravity", nodeId: "node-p1", storeId: "a", force: true, deps });
    const pB = refreshMachineQuota({ harness: "antigravity", nodeId: "node-p1", storeId: "b", force: true, deps });
    await vi.waitFor(() => expect(usageRuns).toBe(1));
    release();
    await Promise.all([pA, pB]);
    expect(usageRuns).toBe(1);

    // Sequential call with a third storeId within 60s is throttled by the per-(harness, nodeId) floor.
    clock = NOW + 20_000;
    const third = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-p1",
      storeId: "c",
      force: true,
      deps,
    });
    expect(third.refreshed).toBe(false);
    expect(third.throttled).toBe(true);
    expect(usageRuns).toBe(1);

    // Flapping Sidekick reconnect within 60s is also capped by the 60s floor.
    clock = NOW + 40_000;
    const flap = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-p1", onConnect: true, deps });
    expect(flap.refreshed).toBe(false);
    expect(flap.throttled).toBe(true);
    expect(usageRuns).toBe(1);
  });

  it("refuses to probe an explicit nodeId that is not an eligible target for the harness (P2a)", async () => {
    const launches: AcpLaunch[] = [];
    const deps = makeRunnerDeps({
      nodeId: "node-unrelated",
      platform: "linux",
      now: () => NOW,
      onOpen: (launch) => {
        launches.push(launch);
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });
    deps.agents = () => [];
    deps.machines = () => [];
    deps.store = () => ({ version: 1, profiles: {} });

    const result = await refreshHarnessMachineQuotas({
      harness: "antigravity",
      nodeId: "node-unrelated",
      force: true,
      deps,
    });
    expect(result).toEqual({ refreshedNodeIds: [], throttledNodeIds: [] });
    expect(launches).toHaveLength(0);
  });

  it("polls every 5 minutes without skipping ticks and keeps low badge while young enough to hold (P2b)", async () => {
    let clock = NOW;
    let usageRuns = 0;
    const deps = makeRunnerDeps({
      nodeId: "node-cadence",
      platform: "linux",
      now: () => clock,
      onOpen: (launch) => {
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        usageRuns += 1;
        // Simulate a 3-second command execution.
        clock += 3_000;
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });

    const first = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-cadence", force: false, deps });
    expect(first.refreshed).toBe(true);
    expect(usageRuns).toBe(1);

    // Reading is still fresh at 5m + 5s (grace covers command time + timer jitter).
    expect(
      readMachineQuotaReading("antigravity", "node-cadence", NOW + MACHINE_QUOTA_POLL_INTERVAL_MS + 5_000)?.stale,
    ).toBe(false);

    // Next 5-minute tick runs cleanly (not skipped to 10 minutes).
    clock = NOW + MACHINE_QUOTA_POLL_INTERVAL_MS;
    const second = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-cadence", force: false, deps });
    expect(second.refreshed).toBe(true);
    expect(usageRuns).toBe(2);

    // Low badge stays "low" at 10m (stale for display, but still <= 15m hold window) and falls back past 15m.
    const lowGroups = parseAgyUsageJson(SAMPLE_USAGE_JSON)!;
    setCachedMachineQuotaEntry("antigravity", "node-cadence", {
      status: "ok",
      observedAt: NOW,
      readAt: NOW,
      nextRefreshAt: NOW + MACHINE_QUOTA_POLL_INTERVAL_MS - 30_000,
      groups: lowGroups,
    });
    const baseStore = {
      version: 1,
      profiles: {
        "google-antigravity:node-cadence": {
          type: "machine" as const,
          provider: "google-antigravity" as const,
          nodeId: "node-cadence",
          status: "signed-in" as const,
          statusAt: NOW,
        },
      },
    };
    const nodes = [
      { nodeId: "node-cadence", displayName: "cadence-box", connected: true, caps: ["sidekick.mode:full-access"] },
    ];
    const at10m = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: baseStore,
      nodes,
      sessions: [],
      hasLiveTurn: () => false,
      now: NOW + 10 * 60_000,
    });
    expect(at10m[0]?.quota?.stale).toBe(true);
    expect(at10m[0]?.quotaState).toBe("low");

    const at16m = buildHarnessMachinesSummary({
      harness: "antigravity",
      store: baseStore,
      nodes,
      sessions: [],
      hasLiveTurn: () => false,
      now: NOW + MACHINE_QUOTA_HOLD_MAX_AGE_MS + 60_000,
    });
    expect(at16m[0]?.quotaState).toBe("ready");
  });

  it.each([
    ["the read asked for on connect", { onConnect: true }],
    ["the background poll", {}],
    ["a refresh the operator asks for", { force: true }],
  ])("reads a computer that was offline moments ago on %s, with no floor or wait", async (_name, asked) => {
    let clock = NOW;
    let connected = false;
    let usageRuns = 0;
    const deps = makeRunnerDeps({
      nodeId: "node-restart",
      platform: "linux",
      now: () => clock,
      onOpen: (launch) => {
        if (launch.command === "/bin/sh") {
          return fakeChannel("/home/test/.local/bin/agy");
        }
        usageRuns += 1;
        return fakeChannel(SAMPLE_USAGE_JSON);
      },
    });
    const connectedNode = deps.getNode;
    deps.getNode = (id) => (connected ? connectedNode(id) : undefined);

    // The sweep at gateway start runs before the computer has reconnected.
    const atStart = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-restart", deps });
    expect(atStart.entry.reason).toBe("offline");

    connected = true;
    clock = NOW + 5_000;
    const afterConnect = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-restart",
      ...asked,
      deps,
    });
    expect(afterConnect.refreshed).toBe(true);
    expect(afterConnect.entry.status).toBe("ok");
    expect(usageRuns).toBe(1);

    // A read has run now, so the 60-second floor holds again.
    clock = NOW + 10_000;
    const again = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-restart", onConnect: true, deps });
    expect(again.throttled).toBe(true);
    expect(usageRuns).toBe(1);
  });

  it("says offline only for a computer that is offline", async () => {
    const deps = makeRunnerDeps({
      nodeId: "node-back",
      platform: "linux",
      now: () => NOW,
      onOpen: () => fakeChannel(""),
    });
    deps.getNode = () => undefined;
    await refreshMachineQuota({ harness: "antigravity", nodeId: "node-back", deps });

    const snapshot = (online: boolean) =>
      buildMachineQuotaSnapshot({
        harness: "antigravity",
        nodeId: "node-back",
        online,
        thresholdPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
        now: NOW,
      });
    expect(snapshot(false).reason).toBe("offline");
    expect(snapshot(true).reason).toBe("not_read_yet");
  });

  it.each([
    ["without full access", { caps: ["sidekick.mode:observe", SIDEKICK_PROCESS_STREAM_CAP] }],
    ["that cannot run process streams", { caps: ["sidekick.mode:full-access"], commands: [] }],
  ])("does not record a connected computer %s as offline, and runs nothing on it", async (_name, change) => {
    const launches: AcpLaunch[] = [];
    const deps = makeRunnerDeps({
      nodeId: "node-limited",
      platform: "linux",
      now: () => NOW,
      onOpen: (launch) => {
        launches.push(launch);
        return fakeChannel("");
      },
    });
    const node = { ...deps.getNode("node-limited")!, ...change };
    deps.getNode = () => node;

    const outcome = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-limited", force: true, deps });
    expect(outcome.refreshed).toBe(false);
    expect(outcome.entry.status).toBe("not_reported");
    expect(outcome.entry.reason).toBe("not_read_yet");
    expect(launches).toHaveLength(0);
  });

  it("records not_installed without falling back to bare PATH binary when findCli returns nothing", async () => {
    const launches: AcpLaunch[] = [];
    const deps = makeRunnerDeps({
      nodeId: "node-missing",
      platform: "linux",
      now: () => NOW,
      onOpen: (launch) => {
        launches.push(launch);
        // findCli returns empty stdout (binary not found).
        return fakeChannel("");
      },
    });
    const outcome = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-missing", force: true, deps });
    expect(outcome.entry.status).toBe("not_reported");
    expect(outcome.entry.reason).toBe("not_installed");
    expect(launches.filter((l) => l.command === "agy")).toHaveLength(0);
  });
});

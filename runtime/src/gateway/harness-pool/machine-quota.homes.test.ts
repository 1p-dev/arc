import { afterEach, describe, expect, it, vi } from "vitest";
import { agyQuotaGroupForModel, parseAgyUsageJson } from "../../../extensions/google-antigravity/antigravity-quota.js";
import { resetComputerCliForTests } from "../../acp/harness-client/computer-cli.js";
import { resetWindowsCliForTests } from "../../acp/harness-client/place/sidekick-windows-place.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "../../acp/harness-client/transport.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/antigravity.js";
import { SIDEKICK_PROCESS_STREAM_CAP, SIDEKICK_PROCESS_STREAM_VERBS } from "../../infra/sidekick-process-stream.js";
import type { MachineRecord } from "../../machines/types.js";
import {
  DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
  clearCachedMachineQuotaForNode,
  evaluateMachineQuotaStartHold,
  getCachedMachineQuotaEntry,
  resetMachineQuotaCacheForTests,
} from "./machine-quota-store.js";
import {
  type MachineQuotaRunnerDeps,
  listEligibleQuotaTargets,
  refreshMachineQuota,
  resetMachineQuotaRunnerForTests,
} from "./machine-quota.js";

const NOW = Date.parse("2026-12-14T22:00:00Z");
const ACCOUNT_HOME = "/home/test";
const AGY = "/home/test/.local/bin/agy";
const HOME_DIR = "agy2-home";

function usageJson(fraction: number): string {
  return JSON.stringify({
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
                remaining_fraction: fraction,
                reset_time: "2026-12-20T08:39:45Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: fraction,
                reset_time: "2026-12-15T00:45:16Z",
              },
            ],
          },
        ],
      },
    },
  });
}

function fakeChannel(stdoutText: string, exitCode = 0): AcpChannel {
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
    stderrTail: () => "",
  };
}

function makeRunnerDeps(params: {
  nodeId: string;
  platform: "linux" | "win32";
  now: () => number;
  onOpen: (launch: AcpLaunch) => Promise<AcpChannel> | AcpChannel;
}): MachineQuotaRunnerDeps {
  const transport: AcpTransport = {
    open: async (launch) => await params.onOpen(launch),
  };
  const node = {
    nodeId: params.nodeId,
    connId: "conn-1",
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

/** A POSIX computer whose default home reads 80% and whose `agy2-home` reads 2%. */
function posixDeps(nodeId: string, now: () => number, launches: AcpLaunch[], onUsage?: () => Promise<void>) {
  return makeRunnerDeps({
    nodeId,
    platform: "linux",
    now,
    onOpen: async (launch) => {
      launches.push(launch);
      if (launch.command === "/bin/sh") {
        return fakeChannel(AGY);
      }
      if (launch.command === "node") {
        return fakeChannel(ACCOUNT_HOME);
      }
      await onUsage?.();
      return fakeChannel(usageJson(launch.env?.HOME ? 0.02 : 0.8));
    },
  });
}

function usageRuns(launches: AcpLaunch[]): AcpLaunch[] {
  return launches.filter((l) => l.command === AGY);
}

const HOME_ENV = {
  HOME: `${ACCOUNT_HOME}/${HOME_DIR}`,
  GIT_CONFIG_GLOBAL: `${ACCOUNT_HOME}/.gitconfig`,
  XDG_CONFIG_HOME: `${ACCOUNT_HOME}/.config`,
  XDG_CACHE_HOME: `${ACCOUNT_HOME}/.cache`,
  XDG_DATA_HOME: `${ACCOUNT_HOME}/.local/share`,
};

function holdFor(nodeId: string, home?: string) {
  return evaluateMachineQuotaStartHold({
    harness: "antigravity",
    displayName: "Antigravity CLI",
    nodeId,
    ...(home ? { home } : {}),
    computerName: "wsl-pc",
    pinnedModel: "antigravity/gemini-4-neon",
    thresholdPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
    now: NOW,
    selectGroup: agyQuotaGroupForModel,
  });
}

afterEach(() => {
  resetMachineQuotaCacheForTests();
  resetMachineQuotaRunnerForTests();
  resetComputerCliForTests();
  resetWindowsCliForTests();
});

describe("machine quota per sign-in home", () => {
  it("lists one target per (computer, home) in use, and a stored home no agent uses, read on its own", () => {
    const machines: MachineRecord[] = [{ name: "dev-wsl", kind: "sidekick", nodeId: "node-wsl", setup: [], notes: "" }];
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:node-wsl~agy3-home": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-wsl",
          status: "signed-in",
          statusAt: NOW,
        },
      },
    };
    const targets = listEligibleQuotaTargets("antigravity", {
      getNode: () => undefined,
      definitionOf: (h) => (h === "antigravity" ? ANTIGRAVITY_HARNESS : undefined),
      machines: () => machines,
      agents: () => [
        { agentId: "agy-a", harness: "antigravity", machine: "dev-wsl", signInHome: null },
        { agentId: "agy-b", harness: "antigravity", machine: "dev-wsl", signInHome: HOME_DIR },
      ],
      store: () => store,
    });
    expect(targets).toHaveLength(3);
    expect(targets).toEqual(
      expect.arrayContaining([
        { nodeId: "node-wsl", computerName: "dev-wsl" },
        { nodeId: "node-wsl", home: HOME_DIR, computerName: "dev-wsl" },
        { nodeId: "node-wsl", home: "agy3-home", computerName: "node-wsl" },
      ]),
    );
  });

  it("never lists a stored home on a Windows computer, where sign-in homes do not exist", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "google-antigravity:node-win~agy3-home": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-win",
          home: "agy3-home",
          status: "signed-in",
          statusAt: NOW,
        },
      },
    };
    const targets = listEligibleQuotaTargets("antigravity", {
      getNode: (nodeId) =>
        nodeId === "node-win"
          ? { nodeId, connId: "c1", displayName: "Win", platform: "win32", caps: [], commands: [] }
          : undefined,
      definitionOf: (h) => (h === "antigravity" ? ANTIGRAVITY_HARNESS : undefined),
      machines: () => [],
      agents: () => [],
      store: () => store,
    });
    expect(targets).toEqual([]);
  });

  it("reads each home with its own env, caches them apart, and holds only the low one", async () => {
    const launches: AcpLaunch[] = [];
    const deps = posixDeps("node-wsl", () => NOW, launches);

    const own = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    const inHome = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-wsl",
      home: HOME_DIR,
      force: true,
      deps,
    });
    expect(own.refreshed).toBe(true);
    expect(inHome.refreshed).toBe(true);
    expect(inHome.throttled).toBe(false);

    const runs = usageRuns(launches);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.args).toEqual(["usage", "--json"]);
    expect(runs[0]?.env?.HOME).toBeUndefined();
    expect(runs[0]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(runs[1]?.args).toEqual(["usage", "--json"]);
    expect(runs[1]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...HOME_ENV });

    const ownEntry = getCachedMachineQuotaEntry("antigravity", "node-wsl");
    const homeEntry = getCachedMachineQuotaEntry("antigravity", { nodeId: "node-wsl", home: HOME_DIR });
    expect(ownEntry?.status).toBe("ok");
    expect(homeEntry?.status).toBe("ok");
    expect(ownEntry).not.toBe(homeEntry);

    expect(holdFor("node-wsl").held).toBe(false);
    const held = holdFor("node-wsl", HOME_DIR);
    expect(held.held).toBe(true);
    if (held.held) {
      expect(held.remainingPercent).toBe(2);
    }

    clearCachedMachineQuotaForNode("node-wsl");
    expect(getCachedMachineQuotaEntry("antigravity", "node-wsl")).toBeUndefined();
    expect(getCachedMachineQuotaEntry("antigravity", { nodeId: "node-wsl", home: HOME_DIR })).toBeUndefined();
  });

  it("keeps the 60s floor and single-flight per home", async () => {
    let clock = NOW;
    const launches: AcpLaunch[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = posixDeps(
      "node-wsl",
      () => clock,
      launches,
      () => gate,
    );

    // Concurrent reads of the default and the home are two runs, not one shared flight.
    const pOwn = refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    const pOwnDup = refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    const pHome = refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-wsl",
      home: HOME_DIR,
      force: true,
      deps,
    });
    await vi.waitFor(() => expect(usageRuns(launches)).toHaveLength(2));
    release();
    const [own, ownDup, inHome] = await Promise.all([pOwn, pOwnDup, pHome]);
    expect(own.entry.status).toBe("ok");
    expect(ownDup.entry).toBe(own.entry);
    expect(inHome.entry.status).toBe("ok");
    expect(usageRuns(launches)).toHaveLength(2);

    // Inside the floor each home is throttled on its own reading.
    clock = NOW + 20_000;
    const ownAgain = await refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    expect(ownAgain.throttled).toBe(true);
    const homeAgain = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-wsl",
      home: HOME_DIR,
      force: true,
      deps,
    });
    expect(homeAgain.throttled).toBe(true);
    expect(usageRuns(launches)).toHaveLength(2);
  });

  it("does not throttle a forced read of the home right after the default's", async () => {
    let clock = NOW;
    const launches: AcpLaunch[] = [];
    const deps = posixDeps("node-wsl", () => clock, launches);

    await refreshMachineQuota({ harness: "antigravity", nodeId: "node-wsl", force: true, deps });
    clock = NOW + 1_000;
    const inHome = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-wsl",
      home: HOME_DIR,
      force: true,
      deps,
    });
    expect(inHome.refreshed).toBe(true);
    expect(inHome.throttled).toBe(false);
    expect(usageRuns(launches)).toHaveLength(2);
  });

  it("never runs the CLI for a home on a Windows place", async () => {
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
        return fakeChannel(usageJson(0.5));
      },
    });

    const outcome = await refreshMachineQuota({
      harness: "antigravity",
      nodeId: "node-win",
      home: HOME_DIR,
      force: true,
      deps,
    });
    expect(outcome.entry.status).toBe("not_reported");
    expect(launches.filter((l) => l.command.endsWith("agy.exe"))).toHaveLength(0);
    expect(getCachedMachineQuotaEntry("antigravity", "node-win")).toBeUndefined();
  });
});

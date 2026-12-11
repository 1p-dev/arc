// The Backup tab's estimate must never hold the gateway.
//
// On mai (2026-10-02) opening the Backup tab stopped the gateway's event loop
// for about 2 s at a time, every 2.4 s, while Past backups sat on "Loading...".
// The cause, measured: resolving the backup's items listed every flow on the
// instance (every Workspace's flows folder walked, every flow parsed) once per
// flow and again for its dependencies, and gave the event loop a turn only
// every 25 items, so each turn did 50 listings back to back. These tests size a
// backup of an instance shaped like that (flows in a few Workspaces among many
// without) and hold the estimate to the turn budget, to one listing per run,
// and to stopping at once when the page lets it go.

import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { captureEnv } from "../test-utils/env.js";
import {
  clearEstimateCacheForTests,
  estimateRunsStarted,
  lookAtBackupSizing,
  measureBackup,
  releaseBackupSizing,
  sizingProgressOf,
} from "./estimate.js";
import { registerBackupGatewayMethods } from "./gateway.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "./pack.js";
import { DEFAULT_PART_BYTES } from "./prepared-set.js";
import { configureScheduledTaskAdapter } from "./scheduled-task-adapter.js";
import { exportSelectionFor, instanceScopeSelection } from "./scope.js";

// Counts the listings of every flow on the instance, passing each through.
const flowListings = vi.hoisted(() => ({ count: 0 }));
vi.mock("../flowdown/list.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../flowdown/list.js")>();
  return {
    ...actual,
    listFlows: async (...args: Parameters<typeof actual.listFlows>) => {
      flowListings.count += 1;
      return await actual.listFlows(...args);
    },
  };
});

const ENV_KEYS = ["HOME", "PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"];

/** Flows across three Workspaces, among Workspaces with no flows folder: the shape that stalled mai. */
const FLOWS = 40;
const WORKSPACES_WITHOUT_FLOWS = 100;

/** The longest the event loop may wait while a backup is sized: the turn budget's 20 ms, with room for a busy test machine. */
const LONGEST_WAIT_MS = 150;

let root = "";
let state = "";
let env: ReturnType<typeof captureEnv>;

beforeEach(() => {
  clearEstimateCacheForTests();
  flowListings.count = 0;
  env = captureEnv(ENV_KEYS);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "estimate-loop-"));
  state = path.join(root, "state");
  const nodeHome = path.join(root, "node");
  const home = path.join(nodeHome, ".1p");
  fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  process.env.HOME = nodeHome;
  process.env.PLAYER_ONE_STATE_DIR = state;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify({ agents: { list: [] } }));
  setOrchestrationDbPathForTests(path.join(state, "jobs", "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(state, "1p.db"));
  getOrchestrationDb();
  getPlayerOneDb();
  configureSkillRoots([path.join(home, "custom-skills")]);
  configureScheduledTaskAdapter({
    list: async () => [],
    getJob: () => undefined,
    restorePortable: async (job) => job,
    remove: async () => ({ removed: false }),
  });
  seedFlows();
});

afterEach(() => {
  configureScheduledTaskAdapter(null);
  clearBackupSkillRootOverridesForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  env.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

function registerWorkspace(id: string, localPath: string): void {
  const now = new Date().toISOString();
  fs.mkdirSync(localPath, { recursive: true });
  getOrchestrationDb()
    .prepare(
      `INSERT INTO workspaces (id, slug, name, description, localPath, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(id, id, id, null, localPath, now, now);
}

/** `FLOWS` flows, each with a vendored runtime of a few folders, in three Workspaces among many without flows. */
function seedFlows(): void {
  for (let n = 0; n < WORKSPACES_WITHOUT_FLOWS; n++) {
    registerWorkspace(`plain-${n}`, path.join(root, "workspaces", `plain-${n}`));
  }
  const homes = ["flows-a", "flows-b", "flows-c"].map((id) => {
    const dir = path.join(root, "workspaces", id);
    registerWorkspace(id, dir);
    return dir;
  });
  for (let n = 0; n < FLOWS; n++) {
    const dir = path.join(homes[n % homes.length], "flows", `flow-${n}`);
    for (let pkg = 0; pkg < 6; pkg++) {
      const lib = path.join(dir, "node_modules", `pkg-${pkg}`, "lib");
      fs.mkdirSync(lib, { recursive: true });
      fs.writeFileSync(path.join(lib, "index.js"), "module.exports = 1;\n");
    }
    fs.writeFileSync(
      path.join(dir, "FLOW.md"),
      `# Flow: flow-${n}\n\n> Flow ${n}.\n\n## Trigger\nWhen a message arrives tagged f${n}.\n\n## Steps\n\n### One\nDo the first thing.\n\n### Two\nDo the second thing.\n`,
    );
  }
}

const scope = { kind: "instance" as const };
const flags = {
  includeDependencies: true,
  includeWorkspaceFiles: true,
  includeSecrets: false,
  includeAgentSkills: true,
  skipOnError: true,
};
const request = { scope, flags, selection: exportSelectionFor(scope, instanceScopeSelection()) };

/** Watches the event loop from a 5 ms timer: the longest it waited for a turn. */
function watchEventLoop(): { stop: () => number } {
  let last = performance.now();
  let longest = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last - 5);
    last = now;
  }, 5);
  return {
    stop: () => {
      clearInterval(timer);
      return longest;
    },
  };
}

describe("sizing a backup of an instance with many flows", () => {
  it("never holds the event loop longer than a turn, and Past backups is answered meanwhile", async () => {
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    // Past backups, asked while the backup is being sized: how long until it is answered.
    const listWaits: number[] = [];
    const askList = (): void => {
      const asked = performance.now();
      setTimeout(() => {
        void handlers.get("backup.export.list")!({
          params: { kind: "full", limit: 20 },
          client: { connect: { scopes: ["operator.read"] } },
          respond: () => listWaits.push(performance.now() - asked),
        });
      }, 0);
    };
    const lists = setInterval(askList, 50);
    const loop = watchEventLoop();
    try {
      const measured = await measureBackup(request, DEFAULT_PART_BYTES);
      expect(measured.counts.flow).toBe(FLOWS);
    } finally {
      clearInterval(lists);
    }
    const longest = loop.stop();
    expect(longest).toBeLessThan(LONGEST_WAIT_MS);
    expect(listWaits.length).toBeGreaterThan(0);
    expect(Math.max(...listWaits)).toBeLessThan(LONGEST_WAIT_MS);
  });

  it("lists the flows once per run, however many flows it carries", async () => {
    await measureBackup(request, DEFAULT_PART_BYTES);
    expect(flowListings.count).toBe(1);
    // A new run lists them afresh: a flow made since is never missed.
    clearEstimateCacheForTests();
    await measureBackup(request, DEFAULT_PART_BYTES);
    expect(flowListings.count).toBe(2);
  });

  it("stops at once when the page that asked lets it go, though its connection stays open", async () => {
    const socket = Object.assign(new EventEmitter(), { readyState: 1 });
    const runs = estimateRunsStarted();
    expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, { socket }, { owner: "alice" }).state).toBe("measuring");
    await vi.waitFor(() => expect(flowListings.count).toBeGreaterThan(0));
    const released = performance.now();
    expect(releaseBackupSizing(request, DEFAULT_PART_BYTES, { socket }, { owner: "alice" })).toBe(true);
    await vi.waitFor(() => expect(sizingProgressOf(request, DEFAULT_PART_BYTES)).toBeNull(), { timeout: 2_000 });
    expect(performance.now() - released).toBeLessThan(1_000);
    expect(socket.listenerCount("close")).toBe(0);
    expect(estimateRunsStarted() - runs).toBe(1);
    // It left no answer: asking again measures afresh.
    expect(releaseBackupSizing(request, DEFAULT_PART_BYTES, { socket }, { owner: "alice" })).toBe(false);
  });

  it("keeps one run for two pages of the same backup, going until the last of them lets it go", async () => {
    const page = () => Object.assign(new EventEmitter(), { readyState: 1 });
    const [first, second] = [page(), page()];
    const runs = estimateRunsStarted();
    expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, { socket: first }, { owner: "alice" }).state).toBe(
      "measuring",
    );
    expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, { socket: second }, { owner: "alice" }).state).toBe(
      "measuring",
    );
    expect(estimateRunsStarted() - runs).toBe(1);
    // One page closes: the other still follows the run.
    expect(releaseBackupSizing(request, DEFAULT_PART_BYTES, { socket: first }, { owner: "alice" })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sizingProgressOf(request, DEFAULT_PART_BYTES)).not.toBeNull();
    // The other asks again: the same run, not a second.
    expect(lookAtBackupSizing(request, DEFAULT_PART_BYTES, { socket: second }, { owner: "alice" }).state).toBe(
      "measuring",
    );
    expect(estimateRunsStarted() - runs).toBe(1);
    // The last page closes: the run stops.
    expect(releaseBackupSizing(request, DEFAULT_PART_BYTES, { socket: second }, { owner: "alice" })).toBe(true);
    await vi.waitFor(() => expect(sizingProgressOf(request, DEFAULT_PART_BYTES)).toBeNull(), { timeout: 2_000 });
  });

  it("lets the measuring go over the gateway, for the connection that asked", async () => {
    const handlers = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as never) },
      { platformVersion: "test" },
    );
    const socket = Object.assign(new EventEmitter(), { readyState: 1 });
    const client = { socket, connect: { scopes: ["operator.read", "operator.write"] } };
    const call = async (method: string, params: Record<string, unknown>) =>
      await new Promise<{ ok: boolean; payload?: unknown; error?: { code: string } }>((resolve) => {
        void handlers.get(method)!({
          params,
          client,
          respond: (ok: boolean, payload?: unknown, error?: { code: string }) => resolve({ ok, payload, error }),
        });
      });
    const params = { scope, flags, selection: instanceScopeSelection() };
    expect(await call("backup.export.estimate", params)).toMatchObject({ ok: true, payload: { state: "measuring" } });
    expect(await call("backup.export.estimate.release", params)).toMatchObject({
      ok: true,
      payload: { released: true },
    });
    await vi.waitFor(() => expect(sizingProgressOf(request, DEFAULT_PART_BYTES)).toBeNull(), { timeout: 2_000 });
    expect(await call("backup.export.estimate.release", params)).toMatchObject({
      ok: true,
      payload: { released: false },
    });
    expect((await call("backup.export.estimate.release", {})).error?.code).toBe("scope_required");
  });

  it("finds identical flows and packs vendored node_modules identically when walkFlowFiles skips node_modules", async () => {
    const { flowPacker } = await import("./pack-flows.js");
    const { resetFlowListingCacheForTests } = await import("../flowdown/list.js");
    const { SizingPartWriter } = await import("./sizing-writer.js");

    const listedWith = await flowPacker.list("all");
    const flowId = "flows-a::flow-0";
    const packFiles = async (id: string): Promise<string[]> => {
      const paths: string[] = [];
      const writer = new SizingPartWriter({ partBytesThreshold: DEFAULT_PART_BYTES });
      const origAppendFile = writer.appendFile.bind(writer);
      writer.appendFile = async (absPath, entryName) => {
        paths.push(entryName);
        return await origAppendFile(absPath, entryName);
      };
      await flowPacker.pack(id, {
        writer,
        includeSecrets: false,
        includeWorkspaceFiles: true,
        includeAgentSkills: true,
        projectIds: [],
        warnings: [],
      } as never);
      return paths.toSorted();
    };
    const packedWith = await packFiles(flowId);
    expect(packedWith.some((entry) => entry.includes("/source/node_modules/"))).toBe(true);
    expect(packedWith.some((entry) => entry.endsWith("/source/FLOW.md"))).toBe(true);

    // Remove every node_modules dir and re-list + re-pack: listed flows and non-node_modules packed entries match.
    for (let n = 0; n < FLOWS; n += 1) {
      const wsId = ["flows-a", "flows-b", "flows-c"][n % 3];
      fs.rmSync(path.join(root, "workspaces", wsId, "flows", `flow-${n}`, "node_modules"), {
        recursive: true,
        force: true,
      });
    }
    resetFlowListingCacheForTests();
    const listedWithout = await flowPacker.list("all");
    expect(listedWithout).toEqual(listedWith);

    const packedWithout = await packFiles(flowId);
    expect(packedWith.filter((entry) => !entry.includes("/source/node_modules/"))).toEqual(packedWithout);
  });
});

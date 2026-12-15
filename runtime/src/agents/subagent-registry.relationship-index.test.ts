import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./subagent-registry.mocks.shared.js";
import { captureEnv } from "../test-utils/env.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  getSubagentRunRelationshipIndex,
  listSubagentRunsForController,
  releaseSubagentRun,
  repointSubagentRunsToManager,
  resetSubagentRegistryForTests,
} from "./subagent-registry.js";
import {
  loadSubagentRegistryFromDisk,
  resolveSubagentRegistryPath,
  saveSubagentRegistryToDisk,
} from "./subagent-registry.store.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/**
 * session_group.get asked the registry for its relationship index on every
 * call, and each call copied every run the instance ever recorded and rebuilt
 * both indexes (15,889 slow calls a day on mai, whole-scan audit row 2). The
 * index is now kept until the runs change. These pin that a lookup no longer
 * reads the run history, and that every change still shows at once.
 */

let reads = 0;

function run(params: {
  runId: string;
  child: string;
  controller: string;
  createdAt: number;
  endedAt?: number;
}): SubagentRunRecord {
  const record: SubagentRunRecord = {
    runId: params.runId,
    childSessionKey: params.child,
    controllerSessionKey: params.controller,
    requesterSessionKey: params.controller,
    requesterDisplayKey: params.controller,
    task: "probe",
    cleanup: "keep",
    createdAt: params.createdAt,
    ...(params.endedAt !== undefined ? { endedAt: params.endedAt } : {}),
  };
  // Every pass over the runs reads each run's child key, so this counts them.
  Object.defineProperty(record, "childSessionKey", {
    enumerable: true,
    configurable: true,
    get: () => {
      reads += 1;
      return params.child;
    },
  });
  return record;
}

const HISTORY = 2_000;

describe("subagent run relationship index", () => {
  const envSnapshot = captureEnv(["PLAYER_ONE_STATE_DIR", "VITEST", "NODE_ENV"]);
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "run-index-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    resetSubagentRegistryForTests({ persist: false });
    for (let index = 0; index < HISTORY; index += 1) {
      addSubagentRunForTests(
        run({
          runId: `history-${index}`,
          child: `agent:main:subagent:old-${index}`,
          controller: `agent:main:old-parent-${index % 50}`,
          createdAt: index,
          endedAt: index + 1,
        }),
      );
    }
    reads = 0;
  });

  afterEach(async () => {
    envSnapshot.restore();
    resetSubagentRegistryForTests({ persist: false });
    vi.restoreAllMocks();
    await fsp.rm(stateDir, { recursive: true, force: true });
  });

  it("reads the run history once, not on every lookup", () => {
    getSubagentRunRelationshipIndex();
    expect(reads).toBe(HISTORY);
    reads = 0;
    for (let call = 0; call < 10; call += 1) {
      getSubagentRunRelationshipIndex();
      listSubagentRunsForController("agent:main:old-parent-3");
      getSubagentRunByChildSessionKey("agent:main:subagent:old-7");
    }
    // Only the runs the lookups return: 40 under the parent, 1 for the child.
    expect(reads).toBeLessThanOrEqual(10 * (HISTORY / 50 + 1));
  });

  it("answers as the whole-map scans did", () => {
    const controllerRuns = listSubagentRunsForController("  agent:main:old-parent-3 ");
    expect(controllerRuns.map((entry) => entry.runId)).toEqual(
      Array.from({ length: HISTORY / 50 }, (_, index) => `history-${3 + index * 50}`),
    );
    expect(listSubagentRunsForController("   ")).toEqual([]);
    expect(getSubagentRunByChildSessionKey(" agent:main:subagent:old-7 ")?.runId).toBe("history-7");
    expect(getSubagentRunByChildSessionKey("agent:main:subagent:nobody")).toBeNull();
    // A caller's copy is its own.
    controllerRuns.length = 0;
    expect(listSubagentRunsForController("agent:main:old-parent-3")).toHaveLength(HISTORY / 50);
  });

  it("shows a new run, a released run and a move on the next lookup", () => {
    const child = "agent:worker:acp:new-child";
    getSubagentRunRelationshipIndex();

    addSubagentRunForTests(run({ runId: "fresh", child, controller: "agent:main:lead-a", createdAt: 10_000 }));
    expect(
      getSubagentRunRelationshipIndex()
        .runsByController.get("agent:main:lead-a")
        ?.map((r) => r.runId),
    ).toEqual(["fresh"]);
    expect(getSubagentRunByChildSessionKey(child)?.runId).toBe("fresh");

    expect(repointSubagentRunsToManager(child, "agent:main:lead-b")).toBe(1);
    const moved = getSubagentRunRelationshipIndex().runsByController;
    expect(moved.get("agent:main:lead-a")).toBeUndefined();
    expect(moved.get("agent:main:lead-b")?.map((r) => r.runId)).toEqual(["fresh"]);

    releaseSubagentRun("fresh");
    expect(getSubagentRunRelationshipIndex().runsByController.get("agent:main:lead-b")).toBeUndefined();
    expect(getSubagentRunByChildSessionKey(child)).toBeNull();
  });

  it("sees a run that ends in place, which changes no index key", () => {
    const child = "agent:worker:acp:twice-run";
    const older = run({ runId: "older", child, controller: "agent:main:lead", createdAt: 10_000 });
    addSubagentRunForTests(older);
    addSubagentRunForTests(
      run({ runId: "newer", child, controller: "agent:main:lead", createdAt: 10_001, endedAt: 10_002 }),
    );
    // An active run wins over a newer ended one.
    expect(getSubagentRunRelationshipIndex().runByChildSessionKey.get(child)?.runId).toBe("older");
    older.endedAt = 10_003;
    // Both ended: the latest by createdAt.
    expect(getSubagentRunRelationshipIndex().runByChildSessionKey.get(child)?.runId).toBe("newer");
    expect(getSubagentRunByChildSessionKey(child)?.runId).toBe("newer");
  });

  it("merges the runs file in production, and sees another process rewrite it", async () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "production";
    const persisted = new Map<string, SubagentRunRecord>([
      [
        "other-process",
        {
          runId: "other-process",
          childSessionKey: "agent:main:subagent:from-disk",
          controllerSessionKey: "agent:main:disk-lead",
          requesterSessionKey: "agent:main:disk-lead",
          requesterDisplayKey: "agent:main:disk-lead",
          task: "t",
          cleanup: "keep",
          createdAt: 1,
        },
      ],
    ]);
    saveSubagentRegistryToDisk(persisted);
    expect(listSubagentRunsForController("agent:main:disk-lead").map((r) => r.runId)).toEqual(["other-process"]);

    // Another process writes the file: different size, so a different stamp.
    const file = resolveSubagentRegistryPath();
    const raw = JSON.parse(await fsp.readFile(file, "utf8")) as { runs: Record<string, SubagentRunRecord> };
    raw.runs["other-process"].controllerSessionKey = "agent:main:another-disk-lead";
    await fsp.writeFile(file, JSON.stringify(raw));
    expect(listSubagentRunsForController("agent:main:disk-lead")).toEqual([]);
    expect(listSubagentRunsForController("agent:main:another-disk-lead").map((r) => r.runId)).toEqual([
      "other-process",
    ]);
  });

  it("repoints persisted disk runs not in memory and preserves unrelated disk runs", () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = "production";
    const movedChild = "agent:main:subagent:disk-moved";
    const otherChild = "agent:main:subagent:disk-other";
    const leadA = "agent:main:disk-lead-a";
    const leadB = "agent:main:disk-lead-b";
    const persisted = new Map<string, SubagentRunRecord>([
      [
        "disk-moved-run",
        {
          runId: "disk-moved-run",
          childSessionKey: movedChild,
          controllerSessionKey: leadA,
          requesterSessionKey: leadA,
          requesterDisplayKey: leadA,
          requesterOrigin: { channel: "webchat", accountId: "acct-a" },
          task: "moved task",
          cleanup: "keep",
          createdAt: 1,
        },
      ],
      [
        "disk-other-run",
        {
          runId: "disk-other-run",
          childSessionKey: otherChild,
          controllerSessionKey: leadA,
          requesterSessionKey: leadA,
          requesterDisplayKey: leadA,
          task: "unrelated task",
          cleanup: "keep",
          createdAt: 2,
        },
      ],
    ]);
    saveSubagentRegistryToDisk(persisted);

    expect(repointSubagentRunsToManager(movedChild, leadB)).toBe(1);
    expect(listSubagentRunsForController(leadA).map((r) => r.runId)).toEqual(["disk-other-run"]);
    expect(listSubagentRunsForController(leadB)).toEqual([
      expect.objectContaining({
        runId: "disk-moved-run",
        childSessionKey: movedChild,
        controllerSessionKey: leadB,
        requesterSessionKey: leadB,
        requesterDisplayKey: leadB,
        requesterOrigin: undefined,
      }),
    ]);

    const onDisk = loadSubagentRegistryFromDisk();
    expect(onDisk.get("disk-moved-run")).toMatchObject({
      controllerSessionKey: leadB,
      requesterSessionKey: leadB,
      requesterDisplayKey: leadB,
      requesterOrigin: undefined,
    });
    expect(onDisk.get("disk-other-run")).toMatchObject({
      controllerSessionKey: leadA,
      requesterSessionKey: leadA,
    });
  });
});

describe("runs.json cache across a save", () => {
  const envSnapshot = captureEnv(["PLAYER_ONE_STATE_DIR"]);
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "runs-save-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    envSnapshot.restore();
    vi.restoreAllMocks();
    await fsp.rm(stateDir, { recursive: true, force: true });
  });

  function savedRuns(): Map<string, SubagentRunRecord> {
    return new Map(
      Array.from({ length: 50 }, (_, index): [string, SubagentRunRecord] => [
        `run-${index}`,
        {
          runId: `run-${index}`,
          childSessionKey: `agent:main:subagent:c-${index}`,
          requesterSessionKey: "agent:main:main",
          requesterDisplayKey: "main",
          requesterOrigin: { channel: "webchat", accountId: "a" },
          task: "t",
          cleanup: "keep",
          createdAt: index,
          ...(index % 2 === 0 ? { endedAt: index + 1, spawnMode: "session" as const } : {}),
        },
      ]),
    );
  }

  it("does not parse the file it just wrote", () => {
    saveSubagentRegistryToDisk(savedRuns());
    const file = resolveSubagentRegistryPath();
    const readFile = vi.spyOn(fs, "readFileSync");
    loadSubagentRegistryFromDisk();
    expect(readFile.mock.calls.filter(([target]) => target === file)).toHaveLength(0);
  });

  it("answers after a save exactly as a parse of the file does", () => {
    saveSubagentRegistryToDisk(savedRuns());
    const fromSave = loadSubagentRegistryFromDisk();
    // Move the stamp so the next read parses the file.
    const file = resolveSubagentRegistryPath();
    fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")} `);
    const fromParse = loadSubagentRegistryFromDisk();
    expect([...fromSave.keys()]).toEqual([...fromParse.keys()]);
    expect(fromSave).toEqual(fromParse);
  });
});

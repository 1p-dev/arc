import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  deleteAgentToolConfig,
  getAgentToolConfig,
  getAllAgentToolConfigs,
  loadToolConfigCache,
  setAgentToolConfig,
  TOOL_CONFIG_VERSION,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";

/**
 * Chunk 05 characterisation: the per-agent tool-config store in
 * plugin-state.json (`toolConfig[agentId]` + `toolConfigVersion`), pinned
 * before it moves to the runtime.
 *
 * TOOL_CONFIG_VERSION is the destructive one: a stored version below it wipes
 * every operator override on the next load (agent-tool-groups.md, "what a
 * bump actually costs"). What is pinned here is that CONTRACT, not the digit:
 * the migration writes the current version, and anything below it wipes. The
 * number itself is meant to move whenever a tool joins a provisioning group,
 * and a literal copy of it here only ever restated the constant while turning
 * every bump into a red suite.
 */

const CURRENT_TOOL_CONFIG_VERSION = TOOL_CONFIG_VERSION;

let directory: string;
let statePath: string;
let previousStateDir: string | undefined;

function writeState(state: Record<string, unknown>): void {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf-8");
}

function readState(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(statePath, "utf-8")) as Record<string, unknown>;
}

function readBytes(): string {
  return fs.readFileSync(statePath, "utf-8");
}

const worker = { group: "worker", alsoAllow: ["oc_cron"], deny: [] };

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tool-config-"));
  statePath = path.join(directory, "plugin-state.json");
  previousStateDir = process.env.EASY_STATE_DIR;
  process.env.EASY_STATE_DIR = directory;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.EASY_STATE_DIR;
  else process.env.EASY_STATE_DIR = previousStateDir;
  fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("TOOL_CONFIG_VERSION migration on load", () => {
  it("wipes every override and stamps the current version when the stored version is older", () => {
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: { a: worker, b: worker },
      ownerAgent: { a: "main" },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: {},
      ownerAgent: { a: "main" },
    });
    expect(getAgentToolConfig("a")).toBeNull();
    expect(log).toHaveBeenCalledWith(
      `[agent-tool-config] migrated v${CURRENT_TOOL_CONFIG_VERSION - 1} -> v${CURRENT_TOOL_CONFIG_VERSION}: cleared 2 per-agent override(s); agents now resolve from pure group defaults`,
    );
  });

  it("treats a missing version as v0 and migrates the same way", () => {
    writeState({ toolConfig: { a: worker } });
    vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readState()).toEqual({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: {} });
  });

  it("leaves a file at the current version untouched, byte for byte", () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { a: worker } });
    const before = readBytes();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readBytes()).toBe(before);
    expect(getAgentToolConfig("a")).toEqual(worker);
    expect(log).not.toHaveBeenCalled();
  });

  it("never downgrades a file a newer build wrote", () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION + 1, toolConfig: { a: worker } });
    const before = readBytes();

    loadToolConfigCache();

    expect(readBytes()).toBe(before);
    expect(getAgentToolConfig("a")).toEqual(worker);
  });

  it("creates the file at the current version on a fresh install, with no overrides", () => {
    // An absent file reads as v0, so the very first load stamps the version
    // and writes an empty map: a fresh install is born migrated.
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(getAllAgentToolConfigs()).toEqual({});
    expect(readState()).toEqual({ toolConfig: {}, toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION });
    expect(log).toHaveBeenCalledWith(
      `[agent-tool-config] migrated v0 -> v${CURRENT_TOOL_CONFIG_VERSION}: cleared 0 per-agent override(s); agents now resolve from pure group defaults`,
    );
  });
});

describe("parsing stored entries", () => {
  it("drops entries without a known group and filters non-string list members", () => {
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: {
        keep: { group: "coordinator", alsoAllow: ["x", 1, null], deny: "not-a-list", updatedAt: 5 },
        unknownGroup: { group: "wizard", alsoAllow: [] },
        noGroup: { alsoAllow: ["x"] },
        notAnObject: "worker",
        stringUpdatedAt: { group: "worker", updatedAt: "yesterday" },
      },
    });

    loadToolConfigCache();

    expect(getAllAgentToolConfigs()).toEqual({
      keep: { group: "coordinator", alsoAllow: ["x"], deny: [], updatedAt: 5 },
      stringUpdatedAt: { group: "worker", alsoAllow: [], deny: [] },
    });
  });

  it("hands out a copy of the cache, not the cache itself", () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { a: worker } });
    loadToolConfigCache();

    const snapshot = getAllAgentToolConfigs();
    delete snapshot.a;

    expect(getAgentToolConfig("a")).toEqual(worker);
  });
});

describe("setAgentToolConfig", () => {
  it("refuses the engram system agent and an unknown group without writing", async () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: {} });
    loadToolConfigCache();
    const before = readBytes();

    await expect(setAgentToolConfig("engram", { group: "worker" })).rejects.toThrow(
      "protected_system_agent",
    );
    await expect(
      setAgentToolConfig("a", { group: "wizard" as unknown as "worker" }),
    ).rejects.toThrow("unknown tool group: wizard");

    expect(readBytes()).toBe(before);
  });

  it("stores a deduplicated, sorted, stamped entry and keeps the file's other keys", async () => {
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { other: worker },
      ownerAgent: { a: "main" },
      preloadSkills: { a: ["x"] },
    });
    loadToolConfigCache();
    const started = Date.now();

    const stored = await setAgentToolConfig("a", {
      group: "worker",
      alsoAllow: ["b", "a", "b", ""],
      deny: ["z", "y", "z"],
    });

    expect(stored).toEqual({
      group: "worker",
      alsoAllow: ["a", "b"],
      deny: ["y", "z"],
      updatedAt: expect.any(Number),
    });
    expect(stored.updatedAt).toBeGreaterThanOrEqual(started);
    expect(getAgentToolConfig("a")).toEqual(stored);
    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { other: worker, a: stored },
      ownerAgent: { a: "main" },
      preloadSkills: { a: ["x"] },
    });
    expect(fs.readdirSync(directory)).toEqual(["plugin-state.json"]);
  });

  it("writes nothing when the file already holds this entry, and keeps its stamp", async () => {
    // The stored entry is what a save of the same group + overrides would
    // write, apart from `updatedAt`. Rewriting the file for that alone moves
    // the operator's "last edit" stamp on a no-op save (verify-10 hand-in 2).
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { a: { group: "worker", alsoAllow: ["a", "b"], deny: ["z"], updatedAt: 1000 } },
      ownerAgent: { a: "main" },
    });
    loadToolConfigCache();
    const before = readBytes();
    // Backdate the file: identical bytes alone would not tell a skipped write
    // from a rewrite of the same content, and only the second touches mtime.
    const pinned = new Date(Date.now() - 60_000);
    fs.utimesSync(statePath, pinned, pinned);
    const beforeMtime = fs.statSync(statePath).mtimeMs;

    // Unsorted and duplicated on the way in: the comparison is against the
    // normalised entry the store would write, not against the caller's lists.
    const stored = await setAgentToolConfig("a", {
      group: "worker",
      alsoAllow: ["b", "a", "b", ""],
      deny: ["z"],
    });

    expect(readBytes()).toBe(before);
    expect(fs.statSync(statePath).mtimeMs).toBe(beforeMtime);
    expect(stored).toEqual({ group: "worker", alsoAllow: ["a", "b"], deny: ["z"], updatedAt: 1000 });
    expect(getAgentToolConfig("a")).toEqual(stored);

    // Control: the same fixture accepts a write, so the unchanged bytes and
    // mtime above mean "no write", not "cannot write".
    await setAgentToolConfig("control", { group: "worker" });
    expect(readBytes()).not.toBe(before);
    expect(fs.statSync(statePath).mtimeMs).not.toBe(beforeMtime);
  });

  it("rewrites and re-stamps when the group, the allows or the denies differ", async () => {
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { a: { group: "worker", alsoAllow: ["a"], deny: [], updatedAt: 1000 } },
    });
    loadToolConfigCache();
    const started = Date.now();

    let before = readBytes();
    const denied = await setAgentToolConfig("a", { group: "worker", alsoAllow: ["a"], deny: ["z"] });
    expect(readBytes()).not.toBe(before);
    expect(denied).toMatchObject({ group: "worker", alsoAllow: ["a"], deny: ["z"] });
    expect(denied.updatedAt ?? 0).toBeGreaterThanOrEqual(started);

    before = readBytes();
    const widened = await setAgentToolConfig("a", {
      group: "worker",
      alsoAllow: ["a", "b"],
      deny: ["z"],
    });
    expect(readBytes()).not.toBe(before);
    expect(widened).toMatchObject({ alsoAllow: ["a", "b"] });

    before = readBytes();
    const regrouped = await setAgentToolConfig("a", {
      group: "coordinator",
      alsoAllow: ["a", "b"],
      deny: ["z"],
    });
    expect(readBytes()).not.toBe(before);
    expect(regrouped).toMatchObject({ group: "coordinator" });
    expect(getAgentToolConfig("a")).toEqual(regrouped);
  });

  it("defaults absent override lists to empty", async () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: {} });
    loadToolConfigCache();

    const stored = await setAgentToolConfig("a", { group: "support" });

    expect(stored).toMatchObject({ group: "support", alsoAllow: [], deny: [] });
  });
});

describe("deleteAgentToolConfig", () => {
  it("does nothing for an agent with no entry, on a file a later write proves writable", async () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { keep: worker } });
    loadToolConfigCache();
    const before = readBytes();

    await deleteAgentToolConfig("absent");
    expect(readBytes()).toBe(before);

    // Control: the same fixture accepts a write, so the unchanged bytes above
    // mean "no write", not "cannot write".
    await setAgentToolConfig("control", { group: "worker" });
    expect(readBytes()).not.toBe(before);
  });

  it("removes the entry and persists the rest", async () => {
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { gone: worker, keep: worker },
      ownerAgent: { gone: "main" },
    });
    loadToolConfigCache();

    await deleteAgentToolConfig("gone");

    expect(getAgentToolConfig("gone")).toBeNull();
    expect(getAgentToolConfig("keep")).toEqual(worker);
    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { keep: worker },
      ownerAgent: { gone: "main" },
    });
  });
});

describe("lazy first load", () => {
  it("reads the file on the first read when nothing loaded the cache explicitly", async () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { a: worker } });
    // The cache is ONE per process (resolveGlobalSingleton), so a fresh module
    // evaluation alone would still see this file's earlier loads; drop the
    // slot to model a process that has not read the store yet.
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("easy.tool-registry.agent-tool-config")];
    vi.resetModules();
    const fresh = await import("../../runtime/src/agents/tools/registry/agent-tool-config.js");

    expect(fresh.getAgentToolConfig("a")).toEqual(worker);
    expect(fresh.getAllAgentToolConfigs()).toEqual({ a: worker });
  });
});

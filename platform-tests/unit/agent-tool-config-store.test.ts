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
import { isKnownGroup, listGroups, readToolGroup } from "../../runtime/src/agents/tools/policy/agent-groups.js";

/**
 * Chunk 05 characterisation: the per-agent tool-config store in
 * plugin-state.json (`toolConfig[agentId]` + `toolConfigVersion`).
 *
 * TOOL_CONFIG_VERSION used to be the destructive one: a stored version below
 * it wiped every operator override on the next load. The operator ruling of
 * 2026-09-14 ended that -- a bump re-resolves group defaults underneath the
 * overrides, it does not throw them away -- so what is pinned here is the new
 * contract: the migration stamps the current version, KEEPS every stored
 * group, `alsoAllow` and `deny`, and drops only a name a finished rename
 * retired. The digit itself is deliberately not restated; it moves whenever a
 * tool joins a provisioning group, and a literal copy of it only ever turned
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
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("TOOL_CONFIG_VERSION migration on load", () => {
  it("keeps every stored group, alsoAllow and deny, and stamps the current version", () => {
    // The defect this closes: mai booted 0.3.233 and logged "migrated v13 ->
    // v14: cleared 2 per-agent override(s)". The deny lived only in this file,
    // so it vanished; the alsoAllow of a tool the template already granted
    // looked preserved because the template put it back. That is the shape
    // reported in #729.
    const denied = { group: "worker", alsoAllow: ["oc_cron"], deny: ["exec"], updatedAt: 1000 };
    const widened = { group: "main", alsoAllow: ["customer_runtime_tool"], deny: [] };
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: { a: denied, b: widened },
      ownerAgent: { a: "main" },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { a: denied, b: widened },
      ownerAgent: { a: "main" },
    });
    expect(getAgentToolConfig("a")).toEqual(denied);
    expect(getAgentToolConfig("b")).toEqual({ ...widened, deny: [] });
    expect(log).toHaveBeenCalledWith(
      `[agent-tool-config] migrated v${CURRENT_TOOL_CONFIG_VERSION - 1} -> v${CURRENT_TOOL_CONFIG_VERSION}: kept 2 per-agent override(s); dropped 0 retired tool name(s)`,
    );
  });

  it("drops a retired spelling from the lists that hold it and names each drop", () => {
    // `host_site` is the one finished rename in RENAMED_TOOL_ALIASES: no tool
    // registers it, no shipped template emits it, and `hosting` answers to the
    // same capability. Removing it takes nothing away (#658) -- it is dead
    // weight that makes every agent construction warn about an unknown entry.
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: {
        a: { group: "worker", alsoAllow: ["host_site", "oc_cron"], deny: ["Host_Site "] },
        b: { group: "worker", alsoAllow: ["hosting"], deny: [] },
      },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(getAgentToolConfig("a")).toEqual({ group: "worker", alsoAllow: ["oc_cron"], deny: [] });
    // The live name is not a retired one: an agent that already names it keeps it.
    expect(getAgentToolConfig("b")).toEqual({ group: "worker", alsoAllow: ["hosting"], deny: [] });
    expect(log).toHaveBeenCalledWith(
      `[agent-tool-config] migrated v${CURRENT_TOOL_CONFIG_VERSION - 1} -> v${CURRENT_TOOL_CONFIG_VERSION}: kept 2 per-agent override(s); dropped 2 retired tool name(s)`,
    );
    expect(log).toHaveBeenCalledWith(
      '[agent-tool-config] migrate: a -- removed "host_site" from alsoAllow (retired spelling of "hosting"; it matched no tool, so nothing is taken away)',
    );
    expect(log).toHaveBeenCalledWith(
      '[agent-tool-config] migrate: a -- removed "Host_Site " from deny (retired spelling of "hosting"; it matched no tool, so nothing is taken away)',
    );
  });

  it("treats a missing version as v0 and still keeps what it finds", () => {
    writeState({ toolConfig: { a: worker } });
    vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readState()).toEqual({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { a: worker } });
    expect(getAgentToolConfig("a")).toEqual(worker);
  });

  it("leaves an entry this build cannot parse on disk rather than deleting it", () => {
    // An unknown group is ignored in memory (parseToolConfigMap), but it is
    // still the operator's data and a newer build may know the name. The
    // migration rewrites only the names it drops.
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: { odd: { group: "wizard", alsoAllow: ["x"] } },
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { odd: { group: "wizard", alsoAllow: ["x"] } },
    });
    expect(getAllAgentToolConfigs()).toEqual({});
  });

  it("is idempotent: the store it just migrated is left untouched, byte for byte", () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1, toolConfig: { a: worker } });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    loadToolConfigCache();
    const migrated = readBytes();

    loadToolConfigCache();

    expect(readBytes()).toBe(migrated);
    expect(log).toHaveBeenCalledTimes(1);
    expect(getAgentToolConfig("a")).toEqual(worker);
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
      `[agent-tool-config] migrated v0 -> v${CURRENT_TOOL_CONFIG_VERSION}: kept 0 per-agent override(s); dropped 0 retired tool name(s)`,
    );
  });
});

describe("a stored override under the former `coder` group", () => {
  // `coder` was `worker` under a second name until agent profiles phase 4. An
  // entry this build does not know the group of is dropped from memory with
  // both of its lists, so without the read below an operator's deny list on a
  // coder-grouped agent would have gone in silence, and the agent's tools with
  // it. What may move is the spelling of the group, and nothing else.
  const lists = { alsoAllow: ["customer_runtime_tool", "oc_cron"], deny: ["exec", "web_search"] };
  const coder = { group: "coder", ...lists, updatedAt: 1000 };
  const asWorker = { group: "worker", ...lists, updatedAt: 1000 };

  it("is no longer a group, and is read as worker", () => {
    expect(isKnownGroup("coder")).toBe(false);
    expect(listGroups().map((group) => group.id)).not.toContain("coder");
    expect(readToolGroup("coder")).toBe("worker");
    // Only the one former name: nothing else is mapped, whatever its case.
    expect(readToolGroup("Coder")).toBeNull();
    expect(readToolGroup("wizard")).toBeNull();
    expect(readToolGroup(undefined)).toBeNull();
    expect(readToolGroup("worker")).toBe("worker");
  });

  it("is rewritten to worker by the migration with both lists and the stamp as they were", () => {
    writeState({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: { ada: coder, bo: { group: "main", alsoAllow: [], deny: ["exec"] } },
      ownerAgent: { ada: "main" },
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    loadToolConfigCache();

    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION,
      toolConfig: { ada: asWorker, bo: { group: "main", alsoAllow: [], deny: ["exec"] } },
      ownerAgent: { ada: "main" },
    });
    expect(getAgentToolConfig("ada")).toEqual(asWorker);
  });

  it("is read with its lists by a save that comes before the migration is stored, and is left as it was stored", async () => {
    // Stored before this release, in a file the migration has not rewritten:
    // its write failed at boot, or a dynamic tool could not be re-aimed. The
    // entry is the only record that ada was `coder`, and the next boot's
    // migration reads it (agent-tool-config-former-group-dynamic-tools.test.ts).
    // So a save changes its own agent's entry, and no other and not the version.
    const unknown = { group: "a-later-builds-group", deny: ["exec"] };
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1, toolConfig: { ada: coder, zed: unknown } });

    const saved = await setAgentToolConfig("bo", { group: "worker", deny: ["exec"] });

    expect(getAgentToolConfig("ada")).toEqual(asWorker);
    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: { ada: coder, zed: unknown, bo: saved },
    });

    // A clear is the same: its own agent's entry goes, and nothing else moves.
    await deleteAgentToolConfig("bo");
    expect(readState()).toEqual({
      toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1,
      toolConfig: { ada: coder, zed: unknown },
    });
  });

  it("stays under the former name when its own agent is saved before the migration is stored", async () => {
    // Saved as `worker` on disk, ada would not be a member when the next boot's
    // migration looks, and the tools aimed at `coder` would never be aimed at
    // her. The lists are the ones the save was given.
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION - 1, toolConfig: { ada: coder } });

    const saved = await setAgentToolConfig("ada", { group: "worker", deny: ["exec"] });

    expect(saved).toMatchObject({ group: "worker", alsoAllow: [], deny: ["exec"] });
    expect(getAgentToolConfig("ada")).toEqual(saved);
    expect((readState().toolConfig as Record<string, unknown>).ada).toEqual({ ...saved, group: "coder" });

    // Moved to another group, she has left the former one, and the entry says so.
    const moved = await setAgentToolConfig("ada", { group: "coordinator" });
    expect((readState().toolConfig as Record<string, unknown>).ada).toEqual(moved);
  });

  it("is stored as worker by a save once the migration is stored", async () => {
    // The former name is kept for the migration to read. With the version
    // stamped nothing reads it again, so a save stores the name the group has.
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { ada: coder } });

    const saved = await setAgentToolConfig("ada", { group: "worker", deny: ["exec"] });

    expect((readState().toolConfig as Record<string, unknown>).ada).toEqual(saved);
  });

  it("is not stored again by a save that says the same thing", async () => {
    writeState({ toolConfigVersion: CURRENT_TOOL_CONFIG_VERSION, toolConfig: { ada: coder } });
    loadToolConfigCache();
    const before = readBytes();

    expect(await setAgentToolConfig("ada", { group: "worker", ...lists })).toEqual(asWorker);
    expect(readBytes()).toBe(before);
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
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("player-one.tool-registry.agent-tool-config")];
    vi.resetModules();
    const fresh = await import("../../runtime/src/agents/tools/registry/agent-tool-config.js");

    expect(fresh.getAgentToolConfig("a")).toEqual(worker);
    expect(fresh.getAllAgentToolConfigs()).toEqual({ a: worker });
  });
});

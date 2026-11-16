/**
 * `ownerAgentId`: which agent is allowed to edit another agent's tools,
 * skills, prompt and shared workspaces.
 *
 * This is the guard behind every sandboxed-agent edit surface, so the two
 * facts that must not drift are the default ("main" owns anything with no
 * recorded owner, which is how the main agent keeps editing ordinary agents)
 * and the refusal message shape. The store is a key inside the shared
 * plugin-state.json, so the writer also has to leave every other key alone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeAgentRecord } from "../../runtime/src/agents/agent-record/remove.js";
import {
  assertOwnerOrThrow,
  getAgentOwner,
  getAllAgentOwners,
  loadAgentOwnershipCache,
  setAgentOwner,
} from "../../runtime/src/agents/sandbox/ownership.js";
import { closePlayerOneDb } from "../../runtime/src/player-one-db/database.js";

let directory = "";
let statePath = "";
let previousStateDir: string | undefined;

function writeState(state: Record<string, unknown>): void {
  fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function readState(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(statePath, "utf-8")) as Record<string, unknown>;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-ownership-"));
  statePath = path.join(directory, "plugin-state.json");
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  loadAgentOwnershipCache();
});

afterEach(() => {
  // The removal reaches 1p.db under this state dir, which is about to go.
  closePlayerOneDb();
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  fs.rmSync(directory, { recursive: true, force: true });
  loadAgentOwnershipCache();
});

describe("reading ownership", () => {
  it("reports no owner when the state file does not exist", () => {
    expect(getAgentOwner("jailed")).toBeNull();
    expect(getAllAgentOwners()).toEqual({});
  });

  it("reports no owner when the state file cannot be parsed", () => {
    fs.writeFileSync(statePath, "{not json\n");
    loadAgentOwnershipCache();

    expect(getAgentOwner("jailed")).toBeNull();
  });

  it("reads a recorded owner", () => {
    writeState({ ownerAgent: { jailed: "main" } });
    loadAgentOwnershipCache();

    expect(getAgentOwner("jailed")).toBe("main");
  });

  it("serves reads from the cache until it is reloaded", () => {
    writeState({ ownerAgent: { jailed: "main" } });
    loadAgentOwnershipCache();
    expect(getAgentOwner("jailed")).toBe("main");

    // An out-of-process edit is not seen: the cache is the read path, which is
    // why every writer in this module refreshes it.
    writeState({ ownerAgent: { jailed: "custodian" } });
    expect(getAgentOwner("jailed")).toBe("main");

    loadAgentOwnershipCache();
    expect(getAgentOwner("jailed")).toBe("custodian");
  });

  it("ignores an ownerAgent value that is not an object", () => {
    writeState({ ownerAgent: "main" });
    loadAgentOwnershipCache();

    expect(getAllAgentOwners()).toEqual({});
  });

  it("drops entries whose owner is not a non-empty string", () => {
    writeState({
      ownerAgent: { good: "main", empty: "", numeric: 7, missing: null, nested: { id: "main" } },
    });
    loadAgentOwnershipCache();

    expect(getAllAgentOwners()).toEqual({ good: "main" });
  });

  it("hands out a copy, so a caller cannot edit the live map", () => {
    writeState({ ownerAgent: { jailed: "main" } });
    loadAgentOwnershipCache();

    const snapshot = getAllAgentOwners();
    snapshot.jailed = "impostor";

    expect(getAgentOwner("jailed")).toBe("main");
  });
});

describe("writing ownership", () => {
  it("persists an assignment and serves it from the cache", async () => {
    expect(await setAgentOwner("jailed", "main")).toBe("main");

    expect(readState().ownerAgent).toEqual({ jailed: "main" });
    expect(getAgentOwner("jailed")).toBe("main");
  });

  it("overwrites an existing assignment", async () => {
    await setAgentOwner("jailed", "main");
    await setAgentOwner("jailed", "custodian");

    expect(readState().ownerAgent).toEqual({ jailed: "custodian" });
    expect(getAgentOwner("jailed")).toBe("custodian");
  });

  it("leaves the other keys of the shared state file alone", async () => {
    writeState({ preloadSkills: { scout: ["web-tools"] }, toolGroups: { scout: ["core"] } });

    await setAgentOwner("jailed", "main");

    expect(readState()).toEqual({
      preloadSkills: { scout: ["web-tools"] },
      toolGroups: { scout: ["core"] },
      ownerAgent: { jailed: "main" },
    });
  });

  it("drops malformed sibling entries as it rewrites the map", async () => {
    writeState({ ownerAgent: { good: "main", empty: "" } });

    await setAgentOwner("jailed", "main");

    expect(readState().ownerAgent).toEqual({ good: "main", jailed: "main" });
  });

  it("refuses an empty agent id or owner id", async () => {
    await expect(setAgentOwner("", "main")).rejects.toThrow("agentId and ownerAgentId are required");
    await expect(setAgentOwner("jailed", "")).rejects.toThrow(
      "agentId and ownerAgentId are required",
    );
  });

  // An assignment has one remover: the removal of everything stored about a
  // deleted agent (agents/agent-record/remove.ts). Its own delete had no caller.
  it("is removed with its agent", async () => {
    await setAgentOwner("jailed", "main");
    await removeAgentRecord("jailed", { store: null });

    expect(readState().ownerAgent).toEqual({});
    expect(getAgentOwner("jailed")).toBeNull();
  });

  it("leaves the file untouched when there is nothing to remove", async () => {
    writeState({ preloadSkills: { scout: [] } });

    await removeAgentRecord("never-owned", { store: null });

    expect(readState()).toEqual({ preloadSkills: { scout: [] } });
  });

  it("keeps the other assignments when one is removed", async () => {
    await setAgentOwner("one", "main");
    await setAgentOwner("two", "custodian");

    await removeAgentRecord("one", { store: null });

    expect(readState().ownerAgent).toEqual({ two: "custodian" });
  });
});

describe("assertOwnerOrThrow", () => {
  it("passes when the caller is the recorded owner", async () => {
    await setAgentOwner("jailed", "custodian");

    expect(() => assertOwnerOrThrow("custodian", "jailed")).not.toThrow();
  });

  it("refuses when the caller is not the recorded owner", async () => {
    await setAgentOwner("jailed", "custodian");

    expect(() => assertOwnerOrThrow("main", "jailed")).toThrow(
      "not_owner: agent 'main' cannot edit 'jailed' (owner is 'custodian')",
    );
  });

  it("treats an unowned agent as owned by main", () => {
    expect(() => assertOwnerOrThrow("main", "ordinary-worker")).not.toThrow();
    expect(() => assertOwnerOrThrow("scout", "ordinary-worker")).toThrow(
      "not_owner: agent 'scout' cannot edit 'ordinary-worker' (owner is 'main')",
    );
  });

  it("refuses an empty caller id against an unowned agent", () => {
    expect(() => assertOwnerOrThrow("", "ordinary-worker")).toThrow("not_owner");
  });

  it("lets an agent that owns itself edit itself", async () => {
    await setAgentOwner("self-owned", "self-owned");

    expect(() => assertOwnerOrThrow("self-owned", "self-owned")).not.toThrow();
  });
});

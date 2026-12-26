/** What `eligibleHarnessesForEntry` answers when nothing is being started: the computers' state and the wording. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import {
  clearCachedMachineQuotaForNode,
  setCachedMachineQuotaEntry,
} from "../../gateway/harness-pool/machine-quota-store.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import {
  eligibleHarnessesForEntry,
  type EligibleHarnessesParams,
  resolveSessionStartTarget,
} from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

const NODE_A = "node-box-a-1111";
const NODE_B = "node-box-b-2222";
const REF_A = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
const REF_B = machineSignInProfileId(NODE_B, "google-antigravity", "home-b");
const NOW = Date.UTC(2026, 11, 23, 2, 0, 0);

let scratch = "";
let savedStateDir: string | undefined;
let projectId = "";

const STORE: AuthProfileStore = {
  version: 1,
  profiles: Object.fromEntries(
    [
      [REF_A, NODE_A, "home-a"],
      [REF_B, NODE_B, "home-b"],
    ].map(([profileId, nodeId, home]) => [
      profileId,
      { type: "machine", provider: "google-antigravity", nodeId, home, status: "signed-in", statusAt: NOW },
    ]),
  ) as AuthProfileStore["profiles"],
};

async function addComputer(name: string, nodeId: string): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
    },
    result: undefined,
  }));
}

function antigravityWhen(offline: readonly string[], asked: Partial<EligibleHarnessesParams> = {}) {
  const answer = eligibleHarnessesForEntry(
    { cfg: {}, projectId, store: STORE, now: NOW, ...asked },
    { familyHarnessesOf: () => [], isNodeOnline: (nodeId) => !offline.includes(nodeId) },
  );
  return answer.harnesses.find((row) => row.harness === "antigravity");
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "eligible-harnesses-asked-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = scratch;
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "routing.db"));
  flushRouterCaches();
  await addComputer("box-alpha", NODE_A);
  await addComputer("box-beta", NODE_B);
  writeAccountPool({
    id: "team",
    name: "Team Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
    allowedHarnesses: ["arc", "claude", "antigravity"],
    harnessSignInRefs: [REF_A, REF_B],
  });
  projectId = createProject({ name: "Asked Project", defaultPoolId: "team" }).id;
});

afterEach(() => {
  clearCachedMachineQuotaForNode(NODE_A);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("asked with a project and no agent", () => {
  it("can run on Antigravity while one of the pool's computers is online", () => {
    expect(antigravityWhen([])).toEqual({ harness: "antigravity", eligible: true });
    expect(antigravityWhen([NODE_A])).toEqual({ harness: "antigravity", eligible: true });
  });

  it("cannot when every one of them is offline, and names them to the operator", () => {
    expect(antigravityWhen([NODE_A, NODE_B])).toEqual({
      harness: "antigravity",
      eligible: false,
      code: "pool_sign_in_none_usable",
      reason:
        'No usable Antigravity CLI sign-in in account pool "Team Pool" (box-alpha (~/home-a): computer is offline; box-beta (~/home-b): computer is offline).',
    });
  });

  it("does not look at the computers for a rule's entry, which outlives a computer being off", () => {
    expect(antigravityWhen([NODE_A, NODE_B], { entry: "antigravity/gemini-3-pro" })?.eligible).toBe(true);
  });
});

describe("a sign-in at its limit or held for quota", () => {
  const atLimit = (...refs: string[]): AuthProfileStore => ({
    ...STORE,
    usageStats: Object.fromEntries(refs.map((ref) => [ref, { usageCooldownUntil: NOW + 3_600_000 }])),
  });
  const poolListing = (harnessSignInRefs: string[]) =>
    writeAccountPool({
      id: "team",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["arc", "claude", "antigravity"],
      harnessSignInRefs,
    });
  const holdGeminiOnA = () => {
    const group = (id: string, name: string, remainingPercent: number) => ({
      id,
      name,
      buckets: [
        {
          id: `${id}-5h`,
          name: "5h",
          window: "5h",
          remainingFraction: remainingPercent / 100,
          remainingPercent,
          usedPercent: 100 - remainingPercent,
          resetAt: NOW + 3_600_000,
        },
      ],
    });
    setCachedMachineQuotaEntry(
      "antigravity",
      { nodeId: NODE_A, home: "home-a" },
      {
        status: "ok",
        observedAt: NOW - 1000,
        readAt: NOW - 1000,
        nextRefreshAt: NOW + 60_000,
        groups: [group("gemini", "Gemini", 0), group("claude-gpt", "Claude and GPT", 90)],
      },
    );
  };
  const canRun = { harness: "antigravity", eligible: true };

  it("doesn't refuse a project when the first is at its limit and a second is free", () => {
    expect(antigravityWhen([], { store: atLimit(REF_A) })).toEqual(canRun);
  });

  it("doesn't refuse a project when its only one is at its limit, and still does when that one is offline", () => {
    poolListing([REF_A]);
    expect(antigravityWhen([], { store: atLimit(REF_A) })).toEqual(canRun);
    expect(antigravityWhen([NODE_A], { store: atLimit(REF_A) })).toMatchObject({
      eligible: false,
      code: "pool_sign_in_none_usable",
    });
  });

  it("doesn't refuse a project on a quota hold, since no model says which quota counts", () => {
    poolListing([REF_A]);
    holdGeminiOnA();
    expect(antigravityWhen([])).toEqual(canRun);
  });

  it.each(["at its limit", "held for quota"])("refuses a named agent as its start is refused, %s", async (how) => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), machine: "box-alpha", reach: "computer" });
    if (how === "held for quota") {
      holdGeminiOnA();
    }
    const store = how === "at its limit" ? atLimit(REF_A) : STORE;
    const start = await resolveSessionStartTarget(
      { agentId: "coder-a", cfg: {}, requestedHarness: "antigravity", poolScope: { projectId }, store, now: NOW },
      { familyHarnessesOf: () => [], isNodeOnline: () => true },
    );
    expect(start).toMatchObject({ kind: "refused", code: "pool_sign_in_resting" });
    const asked = antigravityWhen([], { agentId: "coder-a", store });
    expect(asked).toMatchObject({ eligible: false, code: "pool_sign_in_resting" });
    expect(start).toMatchObject({ error: `${asked?.reason} Nothing was started.` });
  });
});

describe("computer names", () => {
  it.each(["with a project", "with an agent"])("stay out of the answer when asked to, %s", async (how) => {
    let asked: Partial<EligibleHarnessesParams> = {};
    if (how === "with an agent") {
      await setAgentHarness({
        ...defaultAgentHarnessRow("coder-a", "claude"),
        machine: "box-alpha",
        reach: "computer",
      });
      asked = { agentId: "coder-a" };
    }
    expect(antigravityWhen([NODE_A, NODE_B], asked)?.reason).toContain("box-alpha");
    const hidden = antigravityWhen([NODE_A, NODE_B], { ...asked, redactSignInLocations: true });
    expect(hidden?.eligible).toBe(false);
    expect(hidden?.reason).toContain("computer is offline");
    expect(hidden?.reason).not.toMatch(/box-|home-|node-/u);
  });

  it("stay out of the refusal of a harness that can't run on the agent's own computer, asked or started", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), machine: "box-alpha", reach: "computer" });
    writeAccountPool({
      id: "team",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["arc", "claude", "kimi"],
    });
    const deps = { familyHarnessesOf: () => [] };
    const common = { agentId: "coder-a", cfg: {}, store: STORE, now: NOW };
    const kimiWhen = (redactSignInLocations: boolean) =>
      eligibleHarnessesForEntry({ ...common, projectId, redactSignInLocations }, deps).harnesses.find(
        (row) => row.harness === "kimi",
      );
    expect(kimiWhen(false)).toMatchObject({
      code: "harness_sidekick_session_isolation_unsupported",
      reason: expect.stringContaining("box-alpha"),
    });
    expect(kimiWhen(true)?.code).toBe("harness_sidekick_session_isolation_unsupported");
    expect(kimiWhen(true)?.reason).not.toContain("box-alpha");

    const start = await resolveSessionStartTarget(
      { ...common, requestedHarness: "kimi", poolScope: { projectId }, redactSignInLocations: true },
      deps,
    );
    expect(start).toMatchObject({ kind: "refused", error: expect.not.stringContaining("box-alpha") });
  });
});

describe("the ending of a refusal", () => {
  it("says nothing was started only when a start was refused", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), machine: "box-alpha", reach: "computer" });
    for (const asked of [{ projectId }, { projectId, agentId: "coder-a" }]) {
      const answer = eligibleHarnessesForEntry(
        { cfg: {}, store: STORE, now: NOW, ...asked },
        { familyHarnessesOf: () => [] },
      );
      const codex = answer.harnesses.find((row) => row.harness === "codex");
      expect(codex?.reason).toMatch(/^Account pool "Team Pool" does not allow Codex .*\.$/u);
      expect(JSON.stringify(answer)).not.toContain("Nothing was started");
    }

    const start = await resolveSessionStartTarget(
      { agentId: "coder-a", cfg: {}, requestedHarness: "codex", poolScope: { projectId }, store: STORE, now: NOW },
      { familyHarnessesOf: () => [] },
    );
    expect(start).toMatchObject({ kind: "refused", error: expect.stringMatching(/Nothing was started\.$/u) });
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { readHarnessAgentRouting, readHarnessSessionStart } from "../../acp/control-plane/manager.hand-over.js";
import { HARNESSES } from "../../canon/harnesses/index.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { changeMachine } from "../../machines/store.js";
import { readHarnessSessionStanding } from "../../mcp-server/harness-session/standing.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { recordChosenAgentProfile } from "../agent-profiles/store.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { checkHarnessComputer, harnessSessionKeyAuthority } from "../harness-permissions/index.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../routing/store.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import { grantOrdinaryHarnessComputerConsent } from "./ordinary-computer-consent.js";
import { eligibleHarnessesForEntry, resolveSessionStartTarget } from "./session-target-decision.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_CONFIG_PATH = process.env.PLAYER_ONE_CONFIG_PATH;

const NODE_A = "node-dev-workstation-1111";
const NODE_B = "node-dev-laptop-2222";
const PROV = { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 } as const;

let stateDir = "";
let cfg: PlayerOneConfig = {};

function writeTestConfig(config: PlayerOneConfig): void {
  cfg = config;
  const configPath = path.join(stateDir, "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

async function addSidekickMachine(name: string, nodeId: string): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      provenance: PROV,
    },
    result: undefined,
  }));
}

function makeMachineStore(
  profiles: Array<{ profileId: string; nodeId: string; agentUse?: boolean }>,
): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(
      profiles.map((p) => [
        p.profileId,
        {
          type: "machine" as const,
          provider: "google-antigravity",
          nodeId: p.nodeId,
          status: "signed-in" as const,
          statusAt: 1,
        },
      ]),
    ),
    usageStats: {},
    agentUse: Object.fromEntries(
      profiles
        .filter((p) => p.agentUse !== undefined)
        .map((p) => [p.profileId, { allowed: p.agentUse as boolean, by: "operator", at: "2026-12-01T00:00:00.000Z" }]),
    ),
  };
}

beforeEach(async () => {
  closeRoutingStore();
  closePlayerOneDb();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-ordinary-agy-"));
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  flushRouterCaches();

  const plannerWs = path.join(stateDir, "workspaces", "planner");
  fs.mkdirSync(plannerWs, { recursive: true });
  fs.writeFileSync(path.join(plannerWs, "AGENTS.md"), "# Planner rules\nFollow the plan.\n");

  writeTestConfig({
    acp: { enabled: true },
    agents: {
      list: [
        { id: "planner", workspace: plannerWs, tools: { profile: "coding" } },
        { id: "jailbot", sandbox: { mode: "all" }, tools: { profile: "coding" } },
        { id: "publicbot", tools: { profile: "coding" } },
        { id: "noshell", tools: { profile: "coding", deny: ["exec"] } },
      ],
    },
  });
  await recordChosenAgentProfile({ agentId: "publicbot", profile: "public" });

  await addSidekickMachine("dev-workstation", NODE_A);
  await addSidekickMachine("dev-laptop", NODE_B);
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  if (PREV_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
  }
  if (PREV_CONFIG_PATH === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = PREV_CONFIG_PATH;
  }
  if (stateDir) {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

describe("Commit 6: ordinary agents on Antigravity via pool harnessSignInRefs", () => {
  it("honors a single pool-listed Antigravity sign-in (named home and default home), refuses 0/2+/unreadable/agent-use-off with display names only, and keeps sandboxed/public/no-shell refused", async () => {
    const workSignIn = machineSignInProfileId(NODE_A, "google-antigravity", "work");
    const defaultSignIn = machineSignInProfileId(NODE_A, "google-antigravity");
    const laptopSignIn = machineSignInProfileId(NODE_B, "google-antigravity");
    const store = makeMachineStore([
      { profileId: workSignIn, nodeId: NODE_A, agentUse: true },
      { profileId: defaultSignIn, nodeId: NODE_A, agentUse: false },
      { profileId: laptopSignIn, nodeId: NODE_B, agentUse: true },
    ]);
    saveAuthProfileStore(store);

    // 1) Single named home sign-in in settled Default Pool -> honored!
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn],
    });
    const singleNamed = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      routingEntries: ["antigravity/gemini-3-pro[harness=antigravity]"],
      forAgent: true,
      store,
    });
    expect(singleNamed.kind).toBe("target");
    if (singleNamed.kind === "target") {
      expect(singleNamed.target.harness).toBe("antigravity");
      expect(singleNamed.target.ordinaryAgent).toBe(true);
      expect(singleNamed.target.gatewayUnfenced).toBeUndefined();
      expect(singleNamed.target.machine).toMatchObject({ name: "dev-workstation", nodeId: NODE_A });
      expect(singleNamed.target.signInHome).toBe("work");
    }

    // The menu offers it once the operator has approved its computer for the agent, as a person's start needs.
    const offered = (redactSignInLocations = false) =>
      eligibleHarnessesForEntry({ cfg, agentId: "planner", store, redactSignInLocations }).harnesses.find(
        (h) => h.harness === "antigravity",
      );
    expect(offered()).toMatchObject({
      eligible: false,
      code: "ordinary_agent_computer_not_approved",
      reason: expect.stringMatching(
        /^This agent isn't approved to run on dev-workstation yet\. .*approve the access card\.$/,
      ),
    });
    expect(offered(true)?.reason).not.toContain("dev-workstation");
    grantOrdinaryHarnessComputerConsent({
      agentId: "planner",
      nodeId: NODE_A,
      machine: "dev-workstation",
      approvedBy: "operator",
    });
    expect(offered()?.eligible).toBe(true);

    // Sandboxed, public, and no-shell ordinary agents are still refused even when pool lists the sign-in.
    expect(
      await resolveSessionStartTarget({ agentId: "jailbot", cfg, requestedHarness: "antigravity", store }),
    ).toMatchObject({ kind: "refused", code: "ordinary_agent_sandboxed" });
    expect(
      await resolveSessionStartTarget({ agentId: "publicbot", cfg, requestedHarness: "antigravity", store }),
    ).toMatchObject({ kind: "refused", code: "ordinary_agent_public" });
    expect(
      await resolveSessionStartTarget({ agentId: "noshell", cfg, requestedHarness: "antigravity", store }),
    ).toMatchObject({ kind: "refused", code: "ordinary_agent_no_gateway_shell" });

    // 2) Single default-home sign-in with agentUse off: allowed for person, refused for agent.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [defaultSignIn],
    });
    const personOk = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store,
    });
    expect(personOk.kind).toBe("target");
    if (personOk.kind === "target") {
      expect(personOk.target.signInHome).toBeUndefined();
      expect(personOk.target.machine?.name).toBe("dev-workstation");
    }
    const agentUseOff = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store,
    });
    expect(agentUseOff.kind).toBe("refused");
    if (agentUseOff.kind === "refused") {
      expect(agentUseOff.code).toBe("pool_sign_in_agent_use_off");
      expect(agentUseOff.error).toContain("Default Pool");
      expect(agentUseOff.error).toContain("on Accounts & Pools");
      expect(agentUseOff.error).not.toContain("dev-workstation");
      expect(agentUseOff.error).not.toContain(NODE_A);
      expect(agentUseOff.error).not.toContain(defaultSignIn);
    }

    // 3) Multiple sign-ins in pool: takes the first usable one in pool list order (never switches on quota).
    const d2SignIn = machineSignInProfileId(NODE_A, "google-antigravity", "agy-d2");
    const multiStore: AuthProfileStore = {
      version: 1,
      profiles: {
        ...store.profiles,
        [d2SignIn]: {
          type: "machine" as const,
          provider: "google-antigravity",
          nodeId: NODE_A,
          home: "agy-d2",
          status: "signed-in" as const,
          statusAt: 1,
        },
      },
      agentUse: {
        ...store.agentUse,
        [d2SignIn]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
      },
    };
    saveAuthProfileStore(multiStore);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, d2SignIn],
    });
    const firstOfTwo = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: multiStore,
    });
    expect(firstOfTwo.kind).toBe("target");
    if (firstOfTwo.kind === "target") {
      expect(firstOfTwo.target.machine?.name).toBe("dev-workstation");
      expect(firstOfTwo.target.signInHome).toBe("work");
    }
    // The first sign-in at its limit is waited for: the start never moves to the second one.
    const firstAtLimit = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: { ...multiStore, usageStats: { [workSignIn]: { usageCooldownUntil: Date.now() + 3_600_000 } } },
    });
    expect(firstAtLimit).toMatchObject({ kind: "refused", code: "pool_sign_in_resting" });

    // Reordering puts agy-d2 first -> new sessions take agy-d2.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [d2SignIn, workSignIn],
    });
    const reordered = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: multiStore,
    });
    expect(reordered.kind).toBe("target");
    if (reordered.kind === "target") {
      expect(reordered.target.signInHome).toBe("agy-d2");
    }

    // First not allowed for agents (defaultSignIn) -> agent start skips to second (workSignIn).
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [defaultSignIn, workSignIn],
    });
    const skippedAgentUse = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: multiStore,
    });
    expect(skippedAgentUse.kind).toBe("target");
    if (skippedAgentUse.kind === "target") {
      expect(skippedAgentUse.target.signInHome).toBe("work");
    }

    // First signed out (expired) -> skips to second (d2SignIn).
    const expiredFirstStore: AuthProfileStore = {
      ...multiStore,
      profiles: {
        ...multiStore.profiles,
        [workSignIn]: {
          type: "machine" as const,
          provider: "google-antigravity",
          nodeId: NODE_A,
          home: "work",
          status: "expired" as const,
          statusAt: 2,
        },
      },
    };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, d2SignIn],
    });
    const skippedExpired = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: expiredFirstStore,
    });
    expect(skippedExpired.kind).toBe("target");
    if (skippedExpired.kind === "target") {
      expect(skippedExpired.target.signInHome).toBe("agy-d2");
    }

    // First entry has status "needs-verifying" -> stays usable (matching own-sign-in-account.ts), does NOT skip.
    const needsVerifyingStore: AuthProfileStore = {
      ...multiStore,
      profiles: {
        ...multiStore.profiles,
        [workSignIn]: {
          type: "machine" as const,
          provider: "google-antigravity",
          nodeId: NODE_A,
          home: "work",
          status: "needs-verifying" as const,
          statusAt: 2,
        },
      },
    };
    const verifyingOk = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: needsVerifyingStore,
    });
    expect(verifyingOk.kind).toBe("target");
    if (verifyingOk.kind === "target") {
      expect(verifyingOk.target.signInHome).toBe("work");
    }

    // A not-yet-recorded sign-in (absent from store.profiles):
    // - For a person's own chat (forAgent omitted/false): stays usable so the first session ever creates the account.
    // - For an agent start (forAgent: true): fails closed via machineSignInAllowedForAgent (matching agent-use-facts),
    //   refuses without leaking machine/home names, and in a two-entry pool skips to an allowed second entry.
    const unrecordedStore: AuthProfileStore = { version: 1, profiles: {} };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn],
    });
    const unrecordedPersonOk = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store: unrecordedStore,
    });
    expect(unrecordedPersonOk.kind).toBe("target");
    if (unrecordedPersonOk.kind === "target") {
      expect(unrecordedPersonOk.target.signInHome).toBe("work");
    }

    const unrecordedAgentRefused = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: unrecordedStore,
    });
    expect(unrecordedAgentRefused.kind).toBe("refused");
    if (unrecordedAgentRefused.kind === "refused") {
      expect(unrecordedAgentRefused.code).toBe("pool_sign_in_agent_use_off");
      expect(unrecordedAgentRefused.error).toContain("Default Pool");
      expect(unrecordedAgentRefused.error).toContain("on Accounts & Pools");
      expect(unrecordedAgentRefused.error).not.toContain("dev-workstation");
      expect(unrecordedAgentRefused.error).not.toContain("work");
      expect(unrecordedAgentRefused.error).not.toContain(NODE_A);
      expect(unrecordedAgentRefused.error).not.toContain(workSignIn);
    }

    // Two-entry pool with an unrecorded first sign-in and an allowed second sign-in: agent start skips to the second!
    const unrecordedFirstStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [d2SignIn]: {
          type: "machine" as const,
          provider: "google-antigravity",
          nodeId: NODE_A,
          home: "agy-d2",
          status: "signed-in" as const,
          statusAt: 1,
        },
      },
      agentUse: {
        [d2SignIn]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
      },
    };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, d2SignIn],
    });
    const skippedUnrecorded = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: unrecordedFirstStore,
    });
    expect(skippedUnrecorded.kind).toBe("target");
    if (skippedUnrecorded.kind === "target") {
      expect(skippedUnrecorded.target.signInHome).toBe("agy-d2");
    }

    // First entry parked by operator (operatorDisabled) -> skips to second (d2SignIn); all parked -> refused.
    const now = Date.now();
    const parkedFirstStore: AuthProfileStore = {
      ...multiStore,
      operatorDisabled: {
        [workSignIn]: { setAt: now - 1_000, until: now + 3_600_000 },
      },
    };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, d2SignIn],
    });
    const skippedParked = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: parkedFirstStore,
      now,
    });
    expect(skippedParked.kind).toBe("target");
    if (skippedParked.kind === "target") {
      expect(skippedParked.target.signInHome).toBe("agy-d2");
    }

    const allParkedStore: AuthProfileStore = {
      ...parkedFirstStore,
      operatorDisabled: {
        [workSignIn]: { setAt: now - 1_000 },
        [d2SignIn]: { setAt: now - 1_000 },
      },
    };
    // Agent-facing parked refusal names the pool and Accounts, NEVER machine or home names.
    const allParkedAgent = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: allParkedStore,
      now,
    });
    expect(allParkedAgent.kind).toBe("refused");
    if (allParkedAgent.kind === "refused") {
      expect(allParkedAgent.code).toBe("pool_sign_in_parked");
      expect(allParkedAgent.error).toContain("Default Pool");
      expect(allParkedAgent.error).toContain("on Accounts & Pools");
      expect(allParkedAgent.error).not.toContain("dev-workstation");
      expect(allParkedAgent.error).not.toContain("work");
      expect(allParkedAgent.error).not.toContain("agy-d2");
    }
    // Person's own view keeps machine/home detail on parked refusal.
    const allParkedPerson = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store: allParkedStore,
      now,
    });
    expect(allParkedPerson.kind).toBe("refused");
    if (allParkedPerson.kind === "refused") {
      expect(allParkedPerson.code).toBe("pool_sign_in_parked");
      expect(allParkedPerson.error).toContain("dev-workstation (~/work)");
      expect(allParkedPerson.error).toContain("dev-workstation (~/agy-d2)");
    }

    // None usable (first expired, second agent-use off):
    // - Agent-facing refusal names pool and Accounts, NEVER machine/home names or raw ids.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, defaultSignIn],
    });
    const noneUsableAgent = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      forAgent: true,
      store: expiredFirstStore,
    });
    expect(noneUsableAgent.kind).toBe("refused");
    if (noneUsableAgent.kind === "refused") {
      expect(noneUsableAgent.code).toBe("pool_sign_in_none_usable");
      expect(noneUsableAgent.error).toContain("Default Pool");
      expect(noneUsableAgent.error).toContain("on Accounts & Pools");
      expect(noneUsableAgent.error).not.toContain("dev-workstation");
      expect(noneUsableAgent.error).not.toContain("work");
      expect(noneUsableAgent.error).not.toContain("default home");
      expect(noneUsableAgent.error).not.toContain(NODE_A);
      expect(noneUsableAgent.error).not.toContain(workSignIn);
    }
    // - Person's own view on mixed expired + parked keeps machine/home detail (still zero raw ids).
    const personMixedStore: AuthProfileStore = {
      ...expiredFirstStore,
      operatorDisabled: { [d2SignIn]: { setAt: now - 1_000 } },
    };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, d2SignIn],
    });
    const noneUsablePerson = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store: personMixedStore,
      now,
    });
    expect(noneUsablePerson.kind).toBe("refused");
    if (noneUsablePerson.kind === "refused") {
      expect(noneUsablePerson.code).toBe("pool_sign_in_none_usable");
      expect(noneUsablePerson.error).toContain("dev-workstation (~/work)");
      expect(noneUsablePerson.error).toContain("dev-workstation (~/agy-d2)");
      expect(noneUsablePerson.error).not.toContain(NODE_A);
      expect(noneUsablePerson.error).not.toContain(workSignIn);
    }

    // 4) Missing sign-in list -> refused.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [],
    });
    expect(
      await resolveSessionStartTarget({ agentId: "planner", cfg, requestedHarness: "antigravity", store }),
    ).toMatchObject({ kind: "refused", code: "pool_sign_in_not_listed" });

    // 5) Unreadable harness_sign_in_refs_json -> fail closed.
    openRoutingStoreHandle()?.db.exec(
      "UPDATE account_pools SET harness_sign_in_refs_json = '{bad' WHERE id = 'default'",
    );
    expect(
      await resolveSessionStartTarget({ agentId: "planner", cfg, requestedHarness: "antigravity", store }),
    ).toMatchObject({ kind: "refused", code: "pool_sign_in_refs_unreadable" });
  });

  it("opens, hands over, authorizes, and enforces resume revocation when sign-in or antigravity is removed from the pool", async () => {
    const workSignIn = machineSignInProfileId(NODE_A, "google-antigravity", "work");
    const store = makeMachineStore([{ profileId: workSignIn, nodeId: NODE_A, agentUse: true }]);
    saveAuthProfileStore(store);

    const project = createProject({ name: "Agy Ordinary Proj" });
    writeAccountPool({
      id: "agy-pool",
      name: "Agy Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn],
    });
    updateProject(project.id, { defaultPoolId: "agy-pool", allowedPools: ["agy-pool"] });
    writeRoutingTable({
      rules: [
        {
          id: "rule-proj-agy",
          when: [{ provider: "project", value: project.id }],
          use: { models: ["antigravity/gemini-3-pro[harness=antigravity]"] },
        },
      ],
    });

    const chatKey = "agent:planner:chat:cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    setSessionProjectId(chatKey, project.id);

    const initCalls: Array<Parameters<OpenHarnessChatDeps["initialize"]>[0]> = [];
    const openDeps: OpenHarnessChatDeps = {
      initialize: async (p) => {
        initCalls.push(p);
      },
      stampOperatorOrigin: async () => {},
      store,
    };
    // Without operator computer consent, opening is refused and nothing initializes.
    const refusedBeforeConsent = await openHarnessAgentChat(
      { cfg, sessionKey: chatKey, readEntry: () => undefined, byPerson: true },
      openDeps,
    );
    expect(refusedBeforeConsent.kind).toBe("refused");
    expect(initCalls).toHaveLength(0);

    // After the operator approves (planner, NODE_A), opening succeeds.
    grantOrdinaryHarnessComputerConsent({
      agentId: "planner",
      nodeId: NODE_A,
      machine: "dev-workstation",
      approvedBy: "operator",
    });
    const opened = await openHarnessAgentChat(
      { cfg, sessionKey: chatKey, readEntry: () => undefined, byPerson: true },
      openDeps,
    );
    expect(opened).toEqual({ kind: "opened" });
    expect(initCalls).toHaveLength(1);
    expect(initCalls[0]).toMatchObject({
      sessionKey: chatKey,
      agent: "antigravity",
      machine: "dev-workstation",
      signInHome: "work",
    });
    expect(initCalls[0]?.cwd).toBeUndefined();

    // Hand-over & routing for the Sidekick ordinary-agent Antigravity session.
    const target = createSessionTarget({
      sessionKey: chatKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-workstation", nodeId: NODE_A },
      signIn: { home: "work" },
      recordedAt: 1,
    });
    expect(target.ok).toBe(true);
    if (!target.ok) {
      return;
    }
    const entry: SessionEntry = {
      sessionId: "s-agy-1",
      updatedAt: 1,
      ownerAuthority: true,
      acp: {
        backend: "arc",
        agent: "antigravity",
        runtimeSessionName: "run-1",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: target.target,
    };

    expect(harnessSessionKeyAuthority({ sessionKey: chatKey, entry, agentId: "planner", cfg })).toBe("allowed");
    expect(
      readHarnessSessionStanding(
        { credentialId: "hs-agy", sessionKey: chatKey, agentId: "planner", agent: "antigravity" },
        { readEntry: () => entry, loadConfig: () => cfg },
      ).ok,
    ).toBe(true);

    const routing = await readHarnessAgentRouting(chatKey, { cfg, entry, harness: "antigravity" });
    expect(routing).toEqual({ machine: "dev-workstation", signInHome: "work" });

    const start = await readHarnessSessionStart({
      cfg,
      sessionKey: chatKey,
      cwd: undefined,
      entry,
      harness: "antigravity",
    });
    expect(start.computer).toEqual({
      name: "dev-workstation",
      nodeId: NODE_A,
      reach: "computer",
      home: "work",
      ordinaryAgent: true,
    });
    expect(
      checkHarnessComputer({
        definition: HARNESSES.antigravity,
        computer: start.computer!,
        facts: { connected: true, platform: "linux", relay: true, displayName: "dev-workstation" },
        agentId: "planner",
      }),
    ).toEqual({ ok: true, reach: "computer" });
    expect(start.handOver?.text).toContain("dev-workstation");
    expect(start.handOver?.text).toContain("Follow the plan.");
    expect(start.handOver?.text).not.toContain("Arc's delete and protected-path checks don't apply here.");

    // Resume passes while sign-in is in pool — and keeps its original sign-in even if pool order changes.
    const secondSignIn = machineSignInProfileId(NODE_A, "google-antigravity", "agy-d2");
    writeAccountPool({
      id: "agy-pool",
      name: "Agy Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [secondSignIn, workSignIn],
    });
    expect(
      await openHarnessAgentChat(
        { cfg, sessionKey: chatKey, readEntry: () => entry, byPerson: true },
        { initialize: async () => {}, store },
      ),
    ).toEqual({ kind: "ready" });
    expect(await checkHarnessSessionPoolAllowed({ harness: "antigravity", cfg, sessionKey: chatKey, entry })).toEqual({
      ok: true,
    });
    const resumedAfterReorder = await readHarnessSessionStart({
      cfg,
      sessionKey: chatKey,
      cwd: undefined,
      entry,
      harness: "antigravity",
    });
    expect(resumedAfterReorder.computer?.home).toBe("work");

    // Revoke sign-in from pool -> resume refused cleanly without raw ids.
    writeAccountPool({
      id: "agy-pool",
      name: "Agy Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [],
    });
    const signInRevoked = await openHarnessAgentChat(
      { cfg, sessionKey: chatKey, readEntry: () => entry, byPerson: true },
      { initialize: async () => {}, store },
    );
    expect(signInRevoked.kind).toBe("refused");
    if (signInRevoked.kind === "refused") {
      expect(signInRevoked.message).toContain("dev-workstation");
      expect(signInRevoked.message).not.toContain(NODE_A);
      expect(signInRevoked.message).not.toContain(workSignIn);
    }
    const endpointRevoked = await checkHarnessSessionPoolAllowed({
      harness: "antigravity",
      cfg,
      sessionKey: chatKey,
      entry,
    });
    expect(endpointRevoked.ok).toBe(false);

    // Re-add sign-in, remove antigravity from allowedHarnesses -> resume refused too.
    writeAccountPool({
      id: "agy-pool",
      name: "Agy Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "claude"],
      harnessSignInRefs: [workSignIn],
    });
    const harnessRevoked = await openHarnessAgentChat(
      { cfg, sessionKey: chatKey, readEntry: () => entry, byPerson: true },
      { initialize: async () => {}, store },
    );
    expect(harnessRevoked.kind).toBe("refused");
  });
});

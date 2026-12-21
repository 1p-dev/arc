import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { readHarnessAgentRouting, readHarnessSessionStart } from "../../acp/control-plane/manager.hand-over.js";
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
import { harnessSessionKeyAuthority } from "../harness-permissions/index.js";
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

    // eligibleHarnessesForEntry matches!
    const eligible = eligibleHarnessesForEntry({ cfg, agentId: "planner", store });
    expect(eligible.harnesses.find((h) => h.harness === "antigravity")?.eligible).toBe(true);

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
      expect(agentUseOff.error).toContain("dev-workstation");
      expect(agentUseOff.error).not.toContain(NODE_A);
      expect(agentUseOff.error).not.toContain(defaultSignIn);
    }

    // 3) Ambiguous: 2 sign-ins in pool -> refused naming display labels, zero raw ids.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      strategy: { kind: "inherit" },
      accountOrder: [],
      allowedHarnesses: ["arc", "antigravity"],
      harnessSignInRefs: [workSignIn, laptopSignIn],
    });
    const ambiguous = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store,
    });
    expect(ambiguous.kind).toBe("refused");
    if (ambiguous.kind === "refused") {
      expect(ambiguous.code).toBe("pool_sign_in_ambiguous");
      expect(ambiguous.error).toContain("dev-workstation (~/work)");
      expect(ambiguous.error).toContain("dev-laptop (default home)");
      expect(ambiguous.error).not.toContain(NODE_A);
      expect(ambiguous.error).not.toContain(NODE_B);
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
      reach: "folder",
      home: "work",
    });
    expect(start.handOver?.text).toContain("dev-workstation");
    expect(start.handOver?.text).toContain("Follow the plan.");
    expect(start.handOver?.text).not.toContain("Arc's delete and protected-path checks don't apply here.");

    // Resume passes while sign-in is in pool.
    expect(
      await openHarnessAgentChat(
        { cfg, sessionKey: chatKey, readEntry: () => entry, byPerson: true },
        { initialize: async () => {}, store },
      ),
    ).toEqual({ kind: "ready" });
    expect(await checkHarnessSessionPoolAllowed({ harness: "antigravity", cfg, sessionKey: chatKey, entry })).toEqual({
      ok: true,
    });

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

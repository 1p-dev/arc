import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { resolveSessionStorePathForAcp } from "../../acp/runtime/session-meta.js";
import { machineSignInProfileId } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveSessionTranscriptFile } from "../../config/sessions/transcript.js";
import { writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import {
  clearCachedMachineQuotaForNode,
  setCachedMachineQuotaEntry,
} from "../../gateway/harness-pool/machine-quota-store.js";
import { applySessionsPatchToStore } from "../../gateway/sessions-patch.js";
import { setSidekickPromptNodeSource } from "../../infra/sidekick-node-prompt.js";
import { claimLock } from "../../locks/service.js";
import { stopLockService } from "../../locks/sweeper.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { spawnAcpDirect, type SpawnAcpParams } from "../acp-spawn.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { DEFAULT_HARNESS_CHAT_MODELS_DEPS, harnessChatModels } from "../harness-chat-model/chat-models.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { _routerInternals, flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { type StartHarnessDeps, startHarnessTeammate } from "../team-chat/start-harness.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { openHarnessAgentChat } from "./open-chat.js";
import { grantOrdinaryHarnessComputerConsent } from "./ordinary-computer-consent.js";
import {
  eligibleHarnessesForEntry,
  resolveSessionStartTarget as rawResolveSessionStartTarget,
  type SessionStartTargetDeps,
  type SessionStartTargetParams,
} from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, googleAntigravityPlugin]);

const resolveSessionStartTarget = (params: SessionStartTargetParams, deps?: SessionStartTargetDeps) =>
  rawResolveSessionStartTarget(params, { familyHarnessesOf: () => [], ...deps });

const NODE_A = "node-dev-box-a-1111";
const NODE_B = "node-dev-box-b-2222";
const PROV = { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 } as const;
const NOW = Date.UTC(2026, 11, 21, 18, 0, 0);

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;
let savedConfigPath: string | undefined;
let cfg: PlayerOneConfig = {};

function writeTestConfig(next: PlayerOneConfig): void {
  cfg = next;
  const configPath = path.join(scratch, "state", "1p.json");
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2));
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

async function addSidekickMachine(name: string, nodeId: string, seatLimit?: number): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      ...(seatLimit !== undefined ? { seatLimit } : {}),
      provenance: PROV,
    },
    result: undefined,
  }));
}

function machineCred(
  nodeId: string,
  opts?: { home?: string; status?: "signed-in" | "expired" | "needs-verifying"; metadata?: Record<string, string> },
): AuthProfileStore["profiles"][string] {
  return {
    type: "machine",
    provider: "google-antigravity",
    nodeId,
    ...(opts?.home ? { home: opts.home } : {}),
    status: opts?.status ?? "signed-in",
    statusAt: NOW - 10_000,
    ...(opts?.metadata ? { metadata: opts.metadata } : {}),
  };
}

beforeEach(async () => {
  closeRoutingStore();
  closePlayerOneDb();
  clearCachedMachineQuotaForNode(NODE_A);
  clearCachedMachineQuotaForNode(NODE_B);
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "multi-sign-in-r3-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  savedConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();

  const plannerWs = path.join(scratch, "home", "workspaces", "planner");
  fs.mkdirSync(plannerWs, { recursive: true });
  writeTestConfig({
    acp: { enabled: true },
    agents: {
      list: [
        { id: "lead", tools: { profile: "coding" } },
        { id: "planner", workspace: plannerWs, tools: { profile: "coding" } },
      ],
    },
    tools: { agentToAgent: { enabled: true } },
  });

  await addSidekickMachine("box-alpha", NODE_A);
  await addSidekickMachine("box-beta", NODE_B);
});

afterEach(() => {
  stopLockService();
  setSidekickPromptNodeSource(null);
  clearCachedMachineQuotaForNode(NODE_A);
  clearCachedMachineQuotaForNode(NODE_B);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  if (savedConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = savedConfigPath;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("multi-sign-in selection within a harness in pool order", () => {
  const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
  const refB = machineSignInProfileId(NODE_B, "google-antigravity", "home-b");

  it("picks the first usable sign-in in pool order, passes over one that can't be used, and waits for one that is at its limit or held for quota", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });

    const healthyStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a" }),
        [refB]: machineCred(NODE_B, { home: "home-b" }),
      },
      agentUse: {
        [refA]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
        [refB]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
      },
    };

    // 1) Both healthy -> ties break by pool order (refA first).
    const first = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store: healthyStore,
      now: NOW,
    });
    expect(first.kind).toBe("target");
    if (first.kind === "target") {
      expect(first.target.machine?.name).toBe("box-alpha");
      expect(first.target.signInHome).toBe("home-a");
    }

    const start = (store: AuthProfileStore, deps?: SessionStartTargetDeps) =>
      resolveSessionStartTarget({ agentId: "planner", cfg, requestedHarness: "antigravity", store, now: NOW }, deps);
    const waitsForA = (detail: string) => ({
      kind: "refused",
      code: "pool_sign_in_resting",
      error: expect.stringMatching(new RegExp(`box-alpha \\(~/home-a\\) is waiting: ${detail}`)),
    });

    // 2) refA resting -> waits for it, never moves to refB.
    const restA = { [refA]: { usageCooldownUntil: NOW + 30 * 60_000, usageCooldownReason: "limit" as const } };
    const restB = { [refB]: { usageCooldownUntil: NOW + 30 * 60_000, usageCooldownReason: "limit" as const } };
    expect(await start({ ...healthyStore, usageStats: restA })).toMatchObject(waitsForA("at its limit until"));

    // 2b) refB resting: refA waits with it only when both are signed in to the same account.
    expect(await start({ ...healthyStore, usageStats: restB })).toMatchObject({
      kind: "target",
      target: { signInHome: "home-a" },
    });
    const seen = { metadata: { seenEmail: "one@example.com" } };
    const oneAccount: AuthProfileStore = {
      ...healthyStore,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a", ...seen }),
        [refB]: machineCred(NODE_B, { home: "home-b", ...seen }),
      },
    };
    expect(await start({ ...oneAccount, usageStats: restB })).toMatchObject(waitsForA("at its limit until"));

    // 2c) refA both resting and turned off can't be used at all, so refB is taken.
    expect(
      await start({ ...healthyStore, usageStats: restA, operatorDisabled: { [refA]: { setAt: NOW - 1000 } } }),
    ).toMatchObject({ kind: "target", target: { signInHome: "home-b" } });

    // 3) refA parked -> fails over to refB.
    const parkedA: AuthProfileStore = {
      ...healthyStore,
      operatorDisabled: { [refA]: { setAt: NOW - 1000 } },
    };
    expect(
      await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        requestedHarness: "antigravity",
        store: parkedA,
        now: NOW,
      }),
    ).toMatchObject({ kind: "target", target: { signInHome: "home-b" } });

    // 4) refA expired -> fails over to refB.
    const expiredA: AuthProfileStore = {
      ...healthyStore,
      profiles: { ...healthyStore.profiles, [refA]: machineCred(NODE_A, { home: "home-a", status: "expired" }) },
    };
    expect(
      await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        requestedHarness: "antigravity",
        store: expiredA,
        now: NOW,
      }),
    ).toMatchObject({ kind: "target", target: { signInHome: "home-b" } });

    // 5) refA identity-drifted -> takes refB and says why.
    const driftedA: AuthProfileStore = {
      ...healthyStore,
      profiles: {
        ...healthyStore.profiles,
        [refA]: machineCred(NODE_A, { home: "home-a", metadata: { identityDriftAt: String(NOW - 1) } }),
      },
    };
    expect(
      await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        requestedHarness: "antigravity",
        store: driftedA,
        now: NOW,
      }),
    ).toMatchObject({
      kind: "target",
      target: {
        signInHome: "home-b",
        passedOverNote: expect.stringContaining(
          "box-alpha (~/home-a): signed-in account changed and needs the operator's confirmation",
        ),
      },
    });

    // 6) refA quota-held -> waits for it, never moves to refB.
    setCachedMachineQuotaEntry(
      "antigravity",
      { nodeId: NODE_A, home: "home-a" },
      {
        status: "ok",
        observedAt: NOW - 1000,
        readAt: NOW - 1000,
        nextRefreshAt: NOW + 60_000,
        groups: [
          {
            id: "gemini",
            name: "Gemini",
            buckets: [
              {
                id: "5h",
                name: "5h",
                window: "5h",
                remainingFraction: 0,
                remainingPercent: 0,
                usedPercent: 100,
                resetAt: NOW + 3_600_000,
              },
            ],
          },
        ],
      },
    );
    expect(await start(healthyStore)).toMatchObject(waitsForA("quota held at 0%"));
    clearCachedMachineQuotaForNode(NODE_A);

    // 7) refA offline -> fails over to refB.
    expect(
      await resolveSessionStartTarget(
        { agentId: "planner", cfg, requestedHarness: "antigravity", store: healthyStore, now: NOW },
        { isNodeOnline: (nodeId) => nodeId !== NODE_A },
      ),
    ).toMatchObject({ kind: "target", target: { signInHome: "home-b" } });

    // 8) Every seat on refA's computer taken -> still refA: whether the start queues is its agent's seat setting.
    await addSidekickMachine("box-alpha", NODE_A, 1);
    const seatTaken = await claimLock(
      { sessionKey: "agent:lead:main", agentId: "lead" },
      {
        resource: "machine:box-alpha",
        kind: "shared",
        seats: 1,
        reason: "test",
        ttlMs: 3_600_000,
        waitMs: 60_000,
        wakeMode: "wake",
      },
      { queue: false },
    );
    expect(seatTaken.status).toBe("held");
    expect(await start(healthyStore)).toMatchObject({ kind: "target", target: { signInHome: "home-a" } });

    // 9) refA agentUse off on teammate start -> fails over to refB.
    const agentUseOffA: AuthProfileStore = {
      ...healthyStore,
      agentUse: {
        [refA]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" },
        [refB]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
      },
    };
    expect(
      await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        requestedHarness: "antigravity",
        forAgent: true,
        store: agentUseOffA,
        now: NOW,
      }),
    ).toMatchObject({ kind: "target", target: { signInHome: "home-b" } });
  });

  it("takes no sign-in from the pool while Antigravity's stored settings can't be read, and says what to reset", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a" }),
        [refB]: machineCred(NODE_B, { home: "home-b" }),
      },
    };
    const start = () =>
      resolveSessionStartTarget({ agentId: "planner", cfg, requestedHarness: "antigravity", store, now: NOW });

    writeHarnessPoolRecord("antigravity", { accounts: [], out: [refA] });
    expect(await start()).toMatchObject({ kind: "target", target: { signInHome: "home-b" } });

    writeHarnessPoolRecord("antigravity", { accounts: [], out: refA as never });
    const reason =
      "Antigravity CLI's saved settings are damaged, so Arc can't tell which sign-ins were taken out of its account list. The operator can reset these settings on Admin, Harnesses.";
    expect(await start()).toMatchObject({
      kind: "refused",
      code: "harness_settings_unreadable",
      error: `${reason} Nothing was started.`,
    });
    expect(
      eligibleHarnessesForEntry({ cfg, agentId: "planner", store, now: NOW }).harnesses.find(
        (option) => option.harness === "antigravity",
      ),
    ).toEqual({ harness: "antigravity", eligible: false, code: "harness_settings_unreadable", reason });
  });

  it("says which sign-in a start took and why when an earlier one was passed over, naming computers only to a person", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });
    const allowed = { allowed: true, by: "operator" as const, at: "2026-12-01T00:00:00.000Z" };
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a" }),
        [refB]: machineCred(NODE_B, { home: "home-b" }),
      },
      agentUse: { [refA]: allowed, [refB]: allowed },
    };
    const start = async (extra?: Partial<SessionStartTargetParams>, offline?: string) => {
      const res = await resolveSessionStartTarget(
        { agentId: "planner", cfg, requestedHarness: "antigravity", store, now: NOW, ...extra },
        { isNodeOnline: (nodeId) => nodeId !== offline },
      );
      if (res.kind !== "target") {
        throw new Error(`expected a target, got ${res.kind}`);
      }
      return res.target;
    };

    expect((await start()).passedOverNote).toBeUndefined();
    expect(await start({}, NODE_A)).toMatchObject({
      signInHome: "home-b",
      passedOverNote:
        'Antigravity CLI runs on the sign-in on box-beta (~/home-b) in account pool "Default Pool", because the one listed before it can\'t be used now (box-alpha (~/home-a): computer is offline).',
    });
    for (const hidden of [{ forAgent: true }, { redactSignInLocations: true }]) {
      expect(await start(hidden, NODE_A)).toMatchObject({
        signInHome: "home-b",
        passedOverNote:
          'Antigravity CLI runs on sign-in number 2 in account pool "Default Pool", because the one listed before it can\'t be used now (number 1: computer is offline).',
      });
    }
  });

  it("writes that line into a harness agent's new chat, and opens the chat even when it can't be written", async () => {
    const ref1 = machineSignInProfileId(NODE_A, "google-antigravity", "home-1");
    const ref2 = machineSignInProfileId(NODE_A, "google-antigravity", "home-2");
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-noted", "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
    const pool = (harnessSignInRefs: string[]) =>
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
        harnessSignInRefs,
      });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [ref1]: machineCred(NODE_A, { home: "home-1", status: "expired" }),
        [ref2]: machineCred(NODE_A, { home: "home-2" }),
      },
    };
    type AppendNotice = NonNullable<NonNullable<Parameters<typeof openHarnessAgentChat>[1]>["appendNotice"]>;
    const open = (id: string, appendNotice: AppendNotice) =>
      openHarnessAgentChat(
        {
          cfg,
          sessionKey: `agent:coder-noted:acp:${id}`,
          readEntry: () => undefined,
          byPerson: true,
          requestedHarness: "antigravity",
        },
        { initialize: vi.fn(async () => {}), stampOperatorOrigin: async () => {}, store, appendNotice },
      );
    const appendNotice = vi.fn<AppendNotice>(async () => ({ ok: true }));

    pool([ref1, ref2]);
    expect(await open("66666666-6666-4666-8666-666666666666", appendNotice)).toEqual({ kind: "opened" });
    expect(appendNotice).toHaveBeenCalledTimes(1);
    expect(appendNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:coder-noted:acp:66666666-6666-4666-8666-666666666666",
        type: "system-notice",
        data: { source: "account-pools", event: "sign-in-passed-over" },
        text: expect.stringContaining("box-alpha (~/home-1): not signed in"),
      }),
    );
    const failing = vi.fn<AppendNotice>(async () => {
      throw new Error("transcript is locked");
    });
    expect(await open("77777777-7777-4777-8777-777777777777", failing)).toEqual({ kind: "opened" });
    expect(failing).toHaveBeenCalledTimes(1);

    // With the real writer: the line is the new chat's first entry, before any turn.
    const sessionKey = "agent:coder-noted:acp:99999999-9999-4999-8999-999999999999";
    const { storePath } = resolveSessionStorePathForAcp({ cfg, sessionKey });
    const opened = await openHarnessAgentChat(
      { cfg, sessionKey, readEntry: () => undefined, byPerson: true, requestedHarness: "antigravity" },
      {
        initialize: async () => {
          await SessionStore.mutate(storePath, sessionKey, () => ({ sessionId: "sess-noted", updatedAt: Date.now() }));
        },
        stampOperatorOrigin: async () => {},
        store,
      },
    );
    expect(opened).toEqual({ kind: "opened" });
    const { sessionFile } = await resolveSessionTranscriptFile({
      sessionId: "sess-noted",
      sessionKey,
      sessionEntry: SessionStore.get(storePath, sessionKey),
      storePath,
      agentId: "coder-noted",
    });
    const rows = fs.readFileSync(sessionFile, "utf-8").split("\n").filter(Boolean);
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[1] ?? "{}")).toMatchObject({
      message: {
        content: expect.stringContaining("box-alpha (~/home-1): not signed in"),
        playerOneSystem: { type: "system-notice", data: { source: "account-pools", event: "sign-in-passed-over" } },
      },
    });

    pool([ref2]);
    expect(await open("88888888-8888-4888-8888-888888888888", appendNotice)).toEqual({ kind: "opened" });
    expect(appendNotice).toHaveBeenCalledTimes(1);
  });

  it("holds a start on the quota of the model the chat will run: a named one, else the agent's default", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [refA]: machineCred(NODE_A, { home: "home-a" }) },
    };
    const holdOnly = (held: "gemini" | "claude-gpt") => {
      const group = (id: "gemini" | "claude-gpt", name: string) => {
        const remainingPercent = id === held ? 0 : 80;
        return {
          id,
          name,
          buckets: [
            {
              id: "5h",
              name: "5h",
              window: "5h",
              remainingFraction: remainingPercent / 100,
              remainingPercent,
              usedPercent: 100 - remainingPercent,
              resetAt: NOW + 3_600_000,
            },
          ],
        };
      };
      setCachedMachineQuotaEntry(
        "antigravity",
        { nodeId: NODE_A, home: "home-a" },
        {
          status: "ok",
          observedAt: NOW - 1000,
          readAt: NOW - 1000,
          nextRefreshAt: NOW + 60_000,
          groups: [group("gemini", "Gemini"), group("claude-gpt", "Claude and GPT")],
        },
      );
    };
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-claude-default", "antigravity"),
      machine: "box-alpha",
      signInHome: "home-a",
      model: "antigravity/claude-opus-5-5",
    });
    const start = (extra?: Partial<SessionStartTargetParams>) =>
      resolveSessionStartTarget({
        agentId: "agy-claude-default",
        cfg,
        poolScope: { agentId: "agy-claude-default", sessionPoolId: "default" },
        routingEntries: [],
        store,
        now: NOW,
        ...extra,
      });
    const held = { kind: "refused", code: "pool_sign_in_resting", error: expect.stringContaining("quota held at 0%") };

    holdOnly("gemini");
    expect((await start()).kind).toBe("target");
    expect((await start({ routingEntries: ["antigravity/gemini-3-pro[harness=antigravity]"] })).kind).toBe("target");
    expect(await start({ requestedModel: "antigravity/gemini-3-pro" })).toMatchObject(held);

    holdOnly("claude-gpt");
    expect(await start()).toMatchObject(held);
    expect((await start({ requestedModel: "antigravity/gemini-3-pro" })).kind).toBe("target");
    const byCatalogueName = { requestedHarness: "antigravity", requestedModel: "anthropic/claude-opus-5-5" } as const;
    expect(await start(byCatalogueName)).toMatchObject(held);
    holdOnly("gemini");
    expect((await start(byCatalogueName)).kind).toBe("target");
    holdOnly("claude-gpt");

    // Switched from another harness with no model named: the agent's default goes along, an entry's model wins over it.
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude-switched", "claude"),
      machine: "box-alpha",
      reach: "computer",
      model: "anthropic/claude-opus-5-5",
    });
    const switched = {
      agentId: "claude-switched",
      poolScope: { agentId: "claude-switched", sessionPoolId: "default" },
    };
    const geminiEntry = ["antigravity/gemini-3-pro[harness=antigravity]"];
    expect(await start({ ...switched, requestedHarness: "antigravity" })).toMatchObject(held);
    expect((await start({ ...switched, routingEntries: geminiEntry })).kind).toBe("target");
    holdOnly("gemini");
    expect((await start({ ...switched, requestedHarness: "antigravity" })).kind).toBe("target");
    expect(await start({ ...switched, routingEntries: geminiEntry })).toMatchObject({ kind: "refused" });
  });

  it("explains the wait without swapping harness when an explicit Antigravity pick has all sign-ins resting, and falls over to Claude on a routing rule", async () => {
    const planAnthropic: AuthProfileStore["profiles"][string] = {
      type: "oauth",
      provider: "anthropic",
      access: "tok-a",
      refresh: "ref-a",
      expires: NOW + 3_600_000,
    };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });
    const allResting: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:work": planAnthropic,
        [refA]: machineCred(NODE_A, { home: "home-a" }),
        [refB]: machineCred(NODE_B, { home: "home-b" }),
      },
      usageStats: {
        [refA]: { usageCooldownUntil: NOW + 20 * 60_000, usageCooldownReason: "limit" },
        [refB]: { usageCooldownUntil: NOW + 45 * 60_000, usageCooldownReason: "limit" },
      },
    };

    // Explicit pick never silently swaps to Claude; explains the wait for the first sign-in (zero raw ids).
    const explicit = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store: allResting,
      now: NOW,
    });
    expect(explicit.kind).toBe("refused");
    if (explicit.kind === "refused") {
      expect(explicit.error).toContain("box-alpha (~/home-a)");
      expect(explicit.error).not.toContain("box-beta");
      expect(explicit.error).toMatch(/limit|rest|wait/i);
      expect(explicit.error).not.toContain(NODE_A);
      expect(explicit.error).not.toContain(NODE_B);
    }

    // Routing rule prefers Antigravity then Claude -> falls over to Claude when the Antigravity sign-in rests.
    const ruleResult = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      routingEntries: ["antigravity/gemini-3-pro[harness=antigravity]", "anthropic/claude-sonnet-4-6[harness=claude]"],
      store: allResting,
      now: NOW,
    });
    expect(ruleResult.kind).toBe("target");
    if (ruleResult.kind === "target") {
      expect(ruleResult.target.harness).toBe("claude");
      expect(ruleResult.target.entryModel).toBe("anthropic/claude-sonnet-4-6");
      expect(ruleResult.diagnostics).toHaveLength(1);
      expect(ruleResult.diagnostics[0]?.harness).toBe("antigravity");
    }
  });

  it("goes on past a limit on the agent's own route, to each later model where it runs", async () => {
    // The accounts' order drops a rest that is over by the real clock from the store it is handed, so this has real times
    // and a store of its own for every start.
    const resting = (): AuthProfileStore => {
      const now = Date.now();
      const until = (minutes: number) => ({
        usageCooldownUntil: now + minutes * 60_000,
        usageCooldownReason: "limit" as const,
      });
      return {
        version: 1,
        profiles: {
          "anthropic:work": { type: "oauth", provider: "anthropic", access: "tok-a", expires: now + 3_600_000 },
          [refA]: machineCred(NODE_A, { home: "home-a" }),
          [refB]: machineCred(NODE_B, { home: "home-b" }),
        },
        agentUse: {
          [refA]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
          [refB]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
        },
        usageStats: { [refA]: until(20), [refB]: until(45) },
        accountPlace: { "anthropic:work": "routable" },
      };
    };
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });
    // On Arc nothing is pinned: a turn there leaves out the models set to a harness.
    const own = async (...models: string[]) => {
      writeRoutingTable({
        rules: [{ id: "agent-planner", when: [{ provider: "agent", value: "planner" }], use: { models } }],
      });
      return await resolveSessionStartTarget({ agentId: "planner", cfg, store: resting() });
    };
    const onArc = await own("antigravity/gemini-3-pro[harness=antigravity]", "anthropic/claude-sonnet-5-6");
    expect(onArc).toMatchObject({
      kind: "none",
      passedOverHarnessNote: expect.stringMatching(/^This chat runs on Arc.*wait until the sign-in is free again\.$/),
    });
    const onClaude = await own(
      "antigravity/gemini-3-pro[harness=antigravity]",
      "anthropic/claude-sonnet-5-6[harness=claude]",
    );
    expect(onClaude).toMatchObject({
      kind: "target",
      target: {
        harness: "claude",
        entryRule: { ruleId: "agent-planner" },
        passedOverHarnessNote: expect.stringMatching(
          /^This chat runs on Claude Code with .*Sonnet.*, and stays there: /,
        ),
      },
    });
    const redactedOnClaude = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      store: resting(),
      forAgent: true,
      redactSignInLocations: true,
    });
    expect(redactedOnClaude).toMatchObject({
      kind: "target",
      target: {
        harness: "claude",
        passedOverHarnessNote: expect.stringMatching(/^The new chat runs on Claude Code: /),
      },
    });
    if (redactedOnClaude.kind === "target") {
      expect(redactedOnClaude.target.passedOverHarnessNote).not.toMatch(/Sonnet|and stays there|wait until/i);
    }

    // On Arc the line names the model only when no other rule can serve the chat's turns instead.
    setProvidersDbPathForTests(path.join(scratch, "state", "providers.db"));
    try {
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
      saveAuthProfileStore(resting());
      _routerInternals.primedCatalogForTests = {
        known: new Set(["anthropic/claude-sonnet-5-6"]),
        capabilities: new Map(),
        contextWindows: new Map(),
        inputs: new Map(),
        firstModelByProvider: new Map([["anthropic", "claude-sonnet-5-6"]]),
        signature: "past-limit-fixture",
      };
      const ownRule = {
        id: "agent-planner",
        when: [{ provider: "agent", value: "planner" }],
        use: { models: ["antigravity/gemini-3-pro[harness=antigravity]", "anthropic/claude-sonnet-5-6"] },
      };
      const onVoice = {
        id: "on-voice",
        when: [{ provider: "surface", value: "voice" }],
        use: { models: ["anthropic/claude-sonnet-5-6"] },
      };
      const lineWith = async (rules: Array<typeof ownRule>) => {
        writeRoutingTable({ rules });
        flushRouterCaches();
        const decided = await resolveSessionStartTarget({ agentId: "planner", cfg, store: resting() });
        return decided.kind === "none" ? decided.passedOverHarnessNote : decided.kind;
      };
      expect(await lineWith([ownRule])).toMatch(/^This chat runs on Arc with .*Sonnet.*, and stays there: /);
      expect(await lineWith([ownRule, onVoice])).toMatch(/^This chat runs on Arc with .*Sonnet.*, and stays there: /);
      expect(await lineWith([onVoice, ownRule])).toMatch(/^This chat runs on Arc: /);

      writeRoutingTable({ rules: [ownRule] });
      flushRouterCaches();
      const redactedOnArc = await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        store: resting(),
        forAgent: true,
        redactSignInLocations: true,
      });
      expect(redactedOnArc).toMatchObject({
        kind: "none",
        passedOverHarnessNote: expect.stringMatching(/^The new chat runs on Arc: /),
      });
      if (redactedOnArc.kind === "none") {
        expect(redactedOnArc.passedOverHarnessNote).not.toMatch(/Sonnet|and stays there|wait until/i);
      }
    } finally {
      _routerInternals.primedCatalogForTests = null;
      setProvidersDbPathForTests(null);
    }
  });
});

describe("model compatibility for fixed-login harnesses and explicit picks", () => {
  const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");

  it("rejects incompatible models for fixed-login Antigravity and for explicit requestedHarness + requestedModel picks", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [refA]: machineCred(NODE_A, { home: "home-a" }) },
    };

    // A model that is not on Antigravity's own list -> incompatible.
    const badFixedModel = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      requestedModel: "anthropic/claude-haiku-4-5",
      store,
      now: NOW,
    });
    expect(badFixedModel).toMatchObject({
      kind: "refused",
      code: "harness_model_incompatible",
    });

    // Antigravity own model on Claude or Arc -> incompatible, with plain wording and "Nothing was started."
    const badEndpointModel = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "claude",
      requestedModel: "antigravity/gemini-3-pro",
      store,
      now: NOW,
    });
    expect(badEndpointModel).toMatchObject({
      kind: "refused",
      code: "harness_model_incompatible",
      error: "antigravity/gemini-3-pro runs only in Antigravity CLI. Nothing was started.",
    });

    const badNativeModel = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "arc",
      requestedModel: "antigravity/gemini-4-neon",
      store,
      now: NOW,
    });
    expect(badNativeModel).toMatchObject({
      kind: "refused",
      code: "harness_model_incompatible",
      error: "antigravity/gemini-4-neon runs only in Antigravity CLI. Nothing was started.",
    });

    // Explicit pick on Codex with Anthropic model (no usable account / off-wire) -> refused early.
    const badWireOrAccount = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "codex",
      requestedModel: "anthropic/claude-sonnet-4-6",
      store,
      now: NOW,
    });
    expect(badWireOrAccount.kind).toBe("refused");
  });

  it("starts Antigravity on a model its own list has under the translated name, and refuses the rest, in the start and the menu alike", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [refA]: machineCred(NODE_A, { home: "home-a" }) },
    };
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude-to-agy", "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
    const cases = [
      ["anthropic/claude-opus-5-5", "antigravity/claude-opus-5-5"],
      ["google/gemini-4-carbon", "antigravity/gemini-4-carbon"],
      ["antigravity/claude-opus-5-5", "antigravity/claude-opus-5-5"],
      ["antigravity/gemini-5-krypton", "antigravity/gemini-5-krypton"],
      ["anthropic/claude-haiku-4-5", undefined],
      ["openai/gpt-6", undefined],
    ] as const;
    for (const agent of [
      { agentId: "planner" },
      { agentId: "claude-to-agy", poolScope: { agentId: "claude-to-agy", sessionPoolId: "default" } },
    ]) {
      for (const [model, runs] of cases) {
        const label = `${agent.agentId} ${model}`;
        const refused = { kind: "refused", code: "harness_model_incompatible" };
        const picked = await resolveSessionStartTarget({
          ...agent,
          cfg,
          requestedHarness: "antigravity",
          requestedModel: model,
          store,
          now: NOW,
        });
        const routed = await resolveSessionStartTarget({
          ...agent,
          cfg,
          routingEntries: [`${model}[harness=antigravity]`],
          store,
          now: NOW,
        });
        if (runs) {
          expect(picked, label).toMatchObject({ kind: "target", target: { harness: "antigravity" } });
          expect(routed, label).toMatchObject({
            kind: "target",
            target: { harness: "antigravity", entryModel: runs },
          });
        } else {
          expect(picked, label).toMatchObject(refused);
          expect(routed.kind, label).toBe("refused");
        }
      }
    }
    grantOrdinaryHarnessComputerConsent({
      agentId: "planner",
      nodeId: NODE_A,
      machine: "box-alpha",
      approvedBy: "operator",
    });
    for (const [model, runs] of cases) {
      const menu = eligibleHarnessesForEntry(
        { cfg, agentId: "planner", entry: model, store, now: NOW },
        { familyHarnessesOf: () => [] },
      );
      expect(menu.harnesses.find((row) => row.harness === "antigravity")?.eligible, model).toBe(runs !== undefined);
    }
  });

  it("starts an Antigravity agent on its own default past a routing entry for a model that is not on the list, and still refuses that model when it is picked", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [refA]: machineCred(NODE_A, { home: "home-a" }) },
    };
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-own", "antigravity"),
      machine: "box-alpha",
      signInHome: "home-a",
      model: "antigravity/gemini-4-hydrogen",
    });
    const scope = { agentId: "agy-own", poolScope: { agentId: "agy-own", sessionPoolId: "default" } };
    const model = "anthropic/claude-haiku-4-5";

    const routed = await resolveSessionStartTarget({
      ...scope,
      cfg,
      routingEntries: [`${model}[harness=antigravity]`],
      store,
      now: NOW,
    });
    expect(routed).toMatchObject({
      kind: "target",
      target: { harness: "antigravity", switched: false, row: { model: "antigravity/gemini-4-hydrogen" } },
      diagnostics: [],
    });

    const picked = await resolveSessionStartTarget({
      ...scope,
      cfg,
      requestedHarness: "antigravity",
      requestedModel: model,
      store,
      now: NOW,
    });
    expect(picked).toMatchObject({ kind: "refused", code: "harness_model_incompatible" });
    const menu = eligibleHarnessesForEntry(
      { cfg, agentId: "agy-own", poolId: "default", entry: model, store, now: NOW },
      { familyHarnessesOf: () => [] },
    );
    expect(menu.harnesses.find((row) => row.harness === "antigravity")?.eligible).toBe(false);
  });
});

describe("a model of Antigravity's own list named another way, through the start doors", () => {
  const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
  const catalogueName = "anthropic/claude-opus-5-5";
  const ownRef = "antigravity/claude-opus-5-5";
  // The list a new chat reads, with no session open.
  const models: typeof harnessChatModels = (params) =>
    harnessChatModels(params, {
      ...DEFAULT_HARNESS_CHAT_MODELS_DEPS,
      reported: async () => undefined,
      lastOffered: () => undefined,
    });
  let store: AuthProfileStore;

  beforeEach(async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    store = {
      version: 1,
      profiles: { [refA]: machineCred(NODE_A, { home: "home-a" }) },
      agentUse: { [refA]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    };
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude-to-agy", "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
  });

  const routeTo = (agentId: string, entries: string[]) =>
    writeRoutingTable({
      rules: [{ id: "to-agy", when: [{ provider: "agent", value: agentId }], use: { models: entries } }],
    });

  it("opens a person's chat on the harness's own ref, picked or from a routing rule, for a harness agent and an ordinary one", async () => {
    grantOrdinaryHarnessComputerConsent({
      agentId: "planner",
      nodeId: NODE_A,
      machine: "box-alpha",
      approvedBy: "operator",
    });
    for (const agentId of ["claude-to-agy", "planner"]) {
      const open = async (id: string, pick: { model?: string; requestedHarness?: "antigravity" }) => {
        const initialize = vi.fn(async (_input: { model?: string; pinModel?: boolean }) => {});
        const opened = await openHarnessAgentChat(
          { cfg, sessionKey: `agent:${agentId}:acp:${id}`, readEntry: () => undefined, byPerson: true, ...pick },
          { initialize, models, stampOperatorOrigin: async () => {}, store },
        );
        expect(opened, `${agentId} ${JSON.stringify(pick)}`).toEqual({ kind: "opened" });
        return initialize;
      };
      const saved = expect.objectContaining({ agent: "antigravity", model: ownRef, pinModel: true });

      const picked = await open("11111111-1111-4111-8111-111111111111", {
        model: catalogueName,
        requestedHarness: "antigravity",
      });
      expect(picked).toHaveBeenCalledWith(saved);

      routeTo(agentId, [`${catalogueName}[harness=antigravity]`]);
      const routed = await open("12121212-1212-4212-8212-121212121212", {});
      expect(routed).toHaveBeenCalledWith(saved);
    }
  });

  it("applies the first message's model again to the chat it opened, and saves the harness's own ref", async () => {
    for (const agentId of ["claude-to-agy", "planner"]) {
      const sessionKey = `agent:${agentId}:acp:16161616-1616-4616-8616-161616161616`;
      const created = createSessionTarget({
        sessionKey,
        agentId,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "box-alpha", nodeId: NODE_A },
        signIn: { home: "home-a" },
      });
      if (!created.ok) {
        throw new Error(created.error);
      }
      const applied = await applySessionsPatchToStore({
        cfg,
        store: {
          [sessionKey]: {
            sessionId: `sess-${agentId}`,
            updatedAt: NOW,
            acp: {
              agent: "antigravity",
              backend: "arc",
              runtimeSessionName: sessionKey,
              state: "idle",
              mode: "persistent",
              lastActivityAt: NOW,
              modelPinned: true,
              runtimeOptions: { model: ownRef },
            },
            sessionTarget: created.target,
          },
        },
        storeKey: sessionKey,
        patch: { key: sessionKey, model: catalogueName },
      });
      expect(applied, agentId).toMatchObject({
        ok: true,
        entry: {
          acp: { modelPinned: true, runtimeOptions: { model: ownRef } },
          providerOverride: "antigravity",
          modelOverride: "claude-opus-5-5",
        },
      });
    }
  });

  it("starts a teammate on the harness's own ref, named or from a routing rule with another harness behind it", async () => {
    const spawned: SpawnAcpParams[] = [];
    const deps: StartHarnessDeps = {
      spawn: async (input) => {
        spawned.push(input);
        return { status: "accepted", childSessionKey: "agent:claude-to-agy:acp:13131313-1313-4313-8313-131313131313" };
      },
      drives: () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_i, _o, start) => ({ result: await start() }),
      arcTeams: { read: () => undefined, write: async () => true },
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      models,
      store,
    };
    const start = (extra: Record<string, unknown>) =>
      startHarnessTeammate(
        { agentId: "claude-to-agy", title: "Run check", message: "hello", ...extra },
        { agentSessionKey: "agent:lead:main", config: cfg },
        deps,
      );

    expect(await start({ runOn: "antigravity", model: catalogueName })).toMatchObject({
      status: "accepted",
      harness: "antigravity",
      model: ownRef,
    });
    routeTo("claude-to-agy", [`${catalogueName}[harness=antigravity]`, `${catalogueName}[harness=claude]`]);
    expect(await start({})).toMatchObject({ status: "accepted", harness: "antigravity", model: ownRef });
    expect(spawned.map((input) => [input.harness, input.model])).toEqual([
      ["antigravity", ownRef],
      ["antigravity", ownRef],
    ]);
  });

  it("moves a teammate start on to a routing rule's next entry when the Antigravity one is refused", async () => {
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    const withClaude: AuthProfileStore = {
      ...store,
      profiles: {
        ...store.profiles,
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "tok-a",
          refresh: "ref-a",
          expires: Date.now() + 3_600_000,
        },
      },
    };
    const resting: AuthProfileStore = {
      ...withClaude,
      usageStats: { [refA]: { usageCooldownUntil: Date.now() + 20 * 60_000, usageCooldownReason: "limit" } },
    };
    const claudeEntry = `${catalogueName}[harness=claude]`;
    for (const [first, accounts] of [
      ["anthropic/claude-haiku-4-5[harness=antigravity]", withClaude],
      [`${catalogueName}[harness=antigravity]`, resting],
    ] as const) {
      routeTo("claude-to-agy", [first, claudeEntry]);
      const spawn = vi.fn<StartHarnessDeps["spawn"]>(async () => ({
        status: "accepted",
        childSessionKey: "agent:claude-to-agy:acp:15151515-1515-4515-8515-151515151515",
      }));
      const started = await startHarnessTeammate(
        { agentId: "claude-to-agy", title: "Run check", message: "hello" },
        { agentSessionKey: "agent:lead:main", config: cfg },
        {
          spawn,
          drives: () => true,
          mayStartHarness: async () => true,
          startOutsideRouting: async (_i, _o, start) => ({ result: await start() }),
          arcTeams: { read: () => undefined, write: async () => true },
          agentUse: { readFacts: async () => ({ kind: "untouched" }) },
          models: async () => ({
            agentId: "claude-to-agy",
            harness: "claude",
            models: [catalogueName],
            source: "arc",
          }),
          store: accounts,
        },
      );
      expect(started, first).toMatchObject({ status: "accepted", harness: "claude" });
      expect(spawn, first).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses a routing entry that names an account other than the harness's own sign-in, without showing the account", async () => {
    const run = (entry: string) =>
      resolveSessionStartTarget({ agentId: "planner", cfg, routingEntries: [entry], store, now: NOW });
    for (const model of [catalogueName, ownRef]) {
      const refused = await run(`${model}@anthropic:work[harness=antigravity]`);
      expect(refused, model).toMatchObject({
        kind: "refused",
        code: "harness_account_incompatible",
        error: expect.stringContaining("Leave the account out to run on that sign-in"),
      });
      expect(refused, model).toMatchObject({ error: expect.not.stringContaining("anthropic:work") });
    }
    // A harness agent switched to Antigravity, and one already on it, whose entry's model isn't checked.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-own", "antigravity"),
      machine: "box-alpha",
      signInHome: "home-a",
      model: "antigravity/gemini-4-hydrogen",
    });
    for (const agentId of ["claude-to-agy", "agy-own"]) {
      for (const model of [catalogueName, "anthropic/claude-haiku-4-5"]) {
        const refused = await resolveSessionStartTarget({
          agentId,
          cfg,
          poolScope: { agentId, sessionPoolId: "default" },
          routingEntries: [`${model}@anthropic:work[harness=antigravity]`],
          store,
          now: NOW,
        });
        expect(refused, `${agentId} ${model}`).toMatchObject({
          kind: "refused",
          code: "harness_account_incompatible",
        });
      }
    }
    expect(await run(`${ownRef}@${refA}[harness=antigravity]`)).toMatchObject({
      kind: "refused",
      code: "entry_account_not_held",
      error: expect.not.stringContaining(NODE_A),
    });
  });

  it("ends a start at a routing entry that names an account whichever check refuses it, and goes on without one", async () => {
    const refB = machineSignInProfileId(NODE_B, "google-antigravity", "home-b");
    const listSignIns = (harnessSignInRefs: string[]) =>
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:work"],
        strategy: { kind: "inherit" },
        harnessSignInRefs,
      });
    listSignIns([refA]);
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-own", "antigravity"),
      machine: "box-alpha",
      signInHome: "home-a",
      model: "antigravity/gemini-4-hydrogen",
    });
    const usable: AuthProfileStore = {
      ...store,
      profiles: {
        ...store.profiles,
        [refB]: machineCred(NODE_B, { home: "home-b" }),
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "tok-a",
          refresh: "ref-a",
          expires: NOW + 3_600_000,
        },
      },
    };
    const resting: AuthProfileStore = {
      ...usable,
      usageStats: { [refA]: { usageCooldownUntil: NOW + 20 * 60_000, usageCooldownReason: "limit" } },
    };
    const changed: AuthProfileStore = {
      ...usable,
      profiles: {
        ...usable.profiles,
        [refA]: machineCred(NODE_A, { home: "home-a", metadata: { identityDriftAt: String(NOW - 1) } }),
      },
    };
    const turnedOff: AuthProfileStore = { ...usable, operatorDisabled: { [refA]: { setAt: NOW - 1000 } } };
    const nextEntry = "anthropic/claude-sonnet-4-6[harness=claude]";
    const run = (agentId: string, first: string, accounts: AuthProfileStore, offline?: string) =>
      resolveSessionStartTarget(
        {
          agentId,
          cfg,
          poolScope: { agentId, sessionPoolId: "default" },
          routingEntries: [`${first}[harness=antigravity]`, nextEntry],
          // A copy for each run: reading the Claude accounts clears limits that are over by the real clock, not NOW.
          store: structuredClone(accounts),
          now: NOW,
        },
        { isNodeOnline: (nodeId) => nodeId !== offline },
      );
    const endsWith = (code: string) => ({
      kind: "refused",
      code,
      error: expect.stringMatching(/names an account, so no later entry was tried.*Take the account out of the entry/),
      diagnostics: [{ harness: "antigravity", code }],
    });
    const goesOn = { kind: "target", target: { harness: "claude", entryModel: "anthropic/claude-sonnet-4-6" } };

    // An ordinary agent, a harness agent moved to Antigravity, and one already on it.
    for (const agentId of ["planner", "claude-to-agy", "agy-own"]) {
      for (const [name, accounts, code, offline] of [
        [ownRef, resting, "pool_sign_in_resting", undefined],
        [ownRef, changed, "pool_sign_in_none_usable", undefined],
        [ownRef, usable, "pool_sign_in_none_usable", NODE_A],
        // Named without a provider.
        ["claude-opus-5-5", resting, "pool_sign_in_resting", undefined],
      ] as const) {
        const ended = await run(agentId, `${name}@${refA}`, accounts, offline);
        expect(ended, `${agentId} ${name} ${code}`).toMatchObject(endsWith(code));
        expect(ended, agentId).toMatchObject({ error: expect.not.stringContaining(NODE_A) });
        expect(await run(agentId, name, accounts, offline), `${agentId} ${name}`).toMatchObject(goesOn);
      }
      const otherAccount = await run(agentId, `${catalogueName}@anthropic:work`, usable);
      expect(otherAccount, agentId).toMatchObject(endsWith("harness_account_incompatible"));
      expect(otherAccount, agentId).toMatchObject({ error: expect.not.stringContaining("anthropic:work") });
      // A sign-in turned off on Accounts.
      expect(await run(agentId, `${ownRef}@${refA}`, turnedOff), agentId).toMatchObject(
        endsWith("pool_sign_in_parked"),
      );
      expect(await run(agentId, ownRef, turnedOff), agentId).toMatchObject(goesOn);
    }

    // A model that is not on the list ends it too; on the agent's own harness the entry's model isn't checked.
    const unlisted = `anthropic/claude-haiku-4-5@${refA}`;
    for (const agentId of ["planner", "claude-to-agy"]) {
      expect(await run(agentId, unlisted, usable), agentId).toMatchObject(endsWith("harness_model_incompatible"));
    }
    expect(await run("agy-own", unlisted, usable)).toMatchObject({
      kind: "target",
      target: { harness: "antigravity", switched: false },
    });

    // One listed sign-in turned off and the other offline.
    listSignIns([refA, refB]);
    expect(await run("planner", `${ownRef}@${refA}`, turnedOff, NODE_B)).toMatchObject(
      endsWith("pool_sign_in_none_usable"),
    );

    // An account the harness can't take, for an agent with a list of allowed models.
    listSignIns([refA]);
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude-to-agy", "claude"),
      machine: "box-alpha",
      reach: "computer",
      models: [ownRef, "anthropic/claude-sonnet-4-6"],
    });
    expect(await run("claude-to-agy", `${catalogueName}@anthropic:work`, usable)).toMatchObject(
      endsWith("harness_account_incompatible"),
    );
  });

  it("reads an agent's allowed models by the harness's own refs", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("claude-to-agy", "claude"),
      machine: "box-alpha",
      reach: "computer",
      models: [catalogueName],
    });
    const run = (requestedModel: string) =>
      resolveSessionStartTarget({
        agentId: "claude-to-agy",
        cfg,
        poolScope: { agentId: "claude-to-agy", sessionPoolId: "default" },
        requestedHarness: "antigravity",
        requestedModel,
        store,
        now: NOW,
      });
    expect(await run(catalogueName)).toMatchObject({ kind: "target" });
    expect(await run(ownRef)).toMatchObject({ kind: "target" });
    expect(await run("antigravity/gemini-4-carbon")).toMatchObject({
      kind: "refused",
      code: "agent_model_not_allowed",
    });
    const list = await models({
      cfg,
      sessionKey: "agent:claude-to-agy:acp:14141414-1414-4414-8414-141414141414",
      harness: "antigravity",
    });
    expect(list?.models).toEqual([ownRef]);
  });
});

describe("all tried-target reasons returned across all four start doors", () => {
  it("surfaces every tried target's refusal reason through resolveSessionStartTarget, open-chat, start-harness, teammate-tool, and acp-spawn", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-r3", "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
    writeAccountPool({
      id: "empty-r3",
      name: "Empty R3 Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["antigravity", "claude"],
    });
    writeAgentPool("coder-r3", "empty-r3");
    writeRoutingTable({
      rules: [
        {
          id: "r3-multi",
          when: [{ provider: "agent", value: "coder-r3" }],
          use: {
            models: ["antigravity/gemini-3-pro[harness=antigravity]", "anthropic/claude-sonnet-4-6[harness=claude]"],
          },
        },
        {
          // On more than this agent: its own route would end the start at the first app, with that reason alone.
          id: "r3-ordinary",
          when: [{ provider: "agent", op: "in", value: ["planner", "main"] }],
          use: {
            models: ["antigravity/gemini-3-pro[harness=antigravity]", "anthropic/claude-sonnet-4-6[harness=claude]"],
          },
        },
      ],
    });
    writeAgentPool("planner", "empty-r3");
    const emptyStore: AuthProfileStore = { version: 1, profiles: {} };
    saveAuthProfileStore(emptyStore);

    // 1) resolveSessionStartTarget includes BOTH tried targets in error & diagnostics.
    const direct = await resolveSessionStartTarget({
      agentId: "coder-r3",
      cfg,
      store: emptyStore,
      now: NOW,
    });
    expect(direct.kind).toBe("refused");
    if (direct.kind === "refused") {
      expect(direct.diagnostics).toHaveLength(2);
      expect(direct.error).toContain("antigravity");
      expect(direct.error).toContain("claude");
    }

    // 2) openHarnessAgentChat surfaces BOTH reasons and diagnostics.
    const openRes = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: "agent:coder-r3:acp:22222222-2222-4222-8222-222222222222",
        readEntry: () => undefined,
        byPerson: true,
      },
      { initialize: vi.fn(async () => {}), store: emptyStore },
    );
    expect(openRes.kind).toBe("refused");
    if (openRes.kind === "refused") {
      expect(openRes.message).toContain("antigravity");
      expect(openRes.message).toContain("claude");
      expect(openRes.diagnostics).toHaveLength(2);
    }

    // 3) startHarnessTeammate surfaces BOTH reasons and diagnostics.
    const startDeps: StartHarnessDeps = {
      spawn: vi.fn(async () => ({ status: "accepted" as const })),
      drives: () => true,
      mayStartHarness: async () => true,
      startOutsideRouting: async (_i, _o, start) => ({ result: await start() }),
      arcTeams: { read: () => undefined, write: async () => true },
      agentUse: { readFacts: async () => ({ kind: "untouched" }) },
      store: emptyStore,
    };
    const startRes = await startHarnessTeammate(
      { agentId: "coder-r3", title: "Run check", message: "hello" },
      { agentSessionKey: "agent:lead:main", config: cfg },
      startDeps,
    );
    expect(startRes.status).toBe("error");
    expect(startRes.error).toContain("antigravity");
    expect(startRes.error).toContain("claude");
    expect(startRes.diagnostics).toHaveLength(2);

    // 4) teammate tool (ordinary agent hitting multi-entry refusal) surfaces BOTH reasons and diagnostics.
    const tool = createTeammateTool({
      agentSessionKey: "agent:lead:main",
      config: cfg,
    });
    const toolRes = await tool.execute("call-r3", {
      action: "start",
      agentId: "planner",
      title: "Run check",
      message: "hello",
    });
    const payload = toolRes.details as { status?: string; error?: string; diagnostics?: unknown[] };
    expect(payload.status).toBe("error");
    expect(payload.error).toContain("antigravity");
    expect(payload.error).toContain("claude");
    expect(payload.diagnostics).toHaveLength(2);

    // 5) spawnAcpDirect surfaces BOTH reasons and diagnostics.
    const spawnRes = await spawnAcpDirect(
      {
        task: "hello",
        agentId: "coder-r3",
      },
      {
        agentSessionKey: "agent:lead:main",
      },
    );
    expect(spawnRes.status).toBe("error");
    expect(spawnRes.error).toContain("antigravity");
    expect(spawnRes.error).toContain("claude");
    expect(spawnRes.diagnostics).toHaveLength(2);
  });

  it("skips an offline first sign-in on a real start using the bound node registry without injecting isNodeOnline", async () => {
    const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
    const refB = machineSignInProfileId(NODE_B, "google-antigravity", "home-b");
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });
    const healthyStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a" }),
        [refB]: machineCred(NODE_B, { home: "home-b" }),
      },
    };
    // Bind the live node registry source with only NODE_B connected (NODE_A is offline).
    setSidekickPromptNodeSource({
      listConnected: () => [{ nodeId: NODE_B, displayName: "box-beta" }],
    });
    const picked = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      requestedHarness: "antigravity",
      store: healthyStore,
      now: NOW,
    });
    expect(picked.kind).toBe("target");
    if (picked.kind === "target") {
      expect(picked.target.machine?.name).toBe("box-beta");
      expect(picked.target.signInHome).toBe("home-b");
    }
  });

  it("passes over parked and expired sign-ins on a harness agent's own computer, and waits for a resting one", async () => {
    const ref1 = machineSignInProfileId(NODE_A, "google-antigravity", "home-1");
    const ref2 = machineSignInProfileId(NODE_A, "google-antigravity", "home-2");
    const ref3 = machineSignInProfileId(NODE_A, "google-antigravity", "home-3");
    const ref4 = machineSignInProfileId(NODE_A, "google-antigravity", "home-4");
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-multi-home", "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [ref1, ref2, ref3, ref4],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [ref1]: machineCred(NODE_A, { home: "home-1" }),
        [ref2]: machineCred(NODE_A, { home: "home-2" }),
        [ref3]: machineCred(NODE_A, { home: "home-3", status: "expired" }),
        [ref4]: machineCred(NODE_A, { home: "home-4" }),
      },
      operatorDisabled: {
        [ref1]: { setAt: NOW - 1000 },
        [ref2]: { setAt: NOW - 1000 },
      },
    };
    const picked = await resolveSessionStartTarget({
      agentId: "coder-multi-home",
      cfg,
      requestedHarness: "antigravity",
      store,
      now: NOW,
    });
    expect(picked.kind).toBe("target");
    if (picked.kind === "target") {
      expect(picked.target.machine?.name).toBe("box-alpha");
      expect(picked.target.signInHome).toBe("home-4");
    }

    const waiting = await resolveSessionStartTarget({
      agentId: "coder-multi-home",
      cfg,
      requestedHarness: "antigravity",
      store: {
        ...store,
        operatorDisabled: {},
        usageStats: { [ref1]: { usageCooldownUntil: NOW + 30 * 60_000, usageCooldownReason: "limit" } },
      },
      now: NOW,
    });
    expect(waiting).toMatchObject({
      kind: "refused",
      code: "pool_sign_in_resting",
      error: expect.stringContaining("box-alpha (~/home-1)"),
    });
  });

  it("redacts computer and home names from refusal reasons for outside and sandboxed teammate callers", async () => {
    const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
    const refB = machineSignInProfileId(NODE_B, "google-antigravity", "home-b");
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-redacted", "claude"),
      machine: "box-alpha",
      reach: "computer",
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA, refB],
    });
    const liveNow = Date.now();
    const restingStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a" }),
        [refB]: machineCred(NODE_B, { home: "home-b" }),
      },
      agentUse: {
        [refA]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
        [refB]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
      },
      usageStats: {
        [refA]: { usageCooldownUntil: liveNow + 30 * 60_000, usageCooldownReason: "limit" },
        [refB]: { usageCooldownUntil: liveNow + 45 * 60_000, usageCooldownReason: "limit" },
      },
    };
    saveAuthProfileStore(restingStore);

    // 1) Sandboxed caller on ordinary agent (ForPool path): says "an available computer", no box-alpha/box-beta/home-a/home-b.
    const sandboxedTool = createTeammateTool({
      agentSessionKey: "agent:lead:main",
      config: cfg,
      sandboxed: true,
    });
    const ordinaryRes = await sandboxedTool.execute("call-redact-1", {
      action: "start",
      agentId: "planner",
      runOn: "antigravity",
      title: "Run check",
      message: "hello",
    });
    const ordinaryPayload = ordinaryRes.details as { status?: string; error?: string };
    expect(ordinaryPayload.status).toBe("error");
    expect(ordinaryPayload.error).toContain("an available computer");
    expect(ordinaryPayload.error).not.toContain("box-alpha");
    expect(ordinaryPayload.error).not.toContain("box-beta");
    expect(ordinaryPayload.error).not.toContain("home-a");
    expect(ordinaryPayload.error).not.toContain("home-b");

    // 2) Outside caller on harness agent (ForComputer path): says "a sign-in on this computer", no box-alpha/home-a.
    const outsideTool = createTeammateTool({
      agentSessionKey: "agent:lead:main",
      config: cfg,
      senderIsOwner: false,
      operatorDeviceTurn: { origin: { origin: "contact", passedOn: false } },
    });
    const harnessRes = await outsideTool.execute("call-redact-2", {
      action: "start",
      agentId: "coder-redacted",
      runOn: "antigravity",
      title: "Run check",
      message: "hello",
    });
    const harnessPayload = harnessRes.details as { status?: string; error?: string };
    expect(harnessPayload.status).toBe("error");
    expect(harnessPayload.error).toContain("sign-in on this computer");
    expect(harnessPayload.error).not.toContain("box-alpha");
    expect(harnessPayload.error).not.toContain("home-a");
  });

  it("hides computer/home names on openHarnessAgentChat for non-operator callers and strips sign-in ids from multi-target reasons", async () => {
    const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
    const liveNow = Date.now();
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [refA],
    });
    const restingStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [refA]: machineCred(NODE_A, { home: "home-a" }),
      },
      usageStats: {
        [refA]: { usageCooldownUntil: liveNow + 30 * 60_000, usageCooldownReason: "limit" },
      },
    };

    // 1) openHarnessAgentChat with byPerson: false (non-operator) on a start refusal hides computer & home names.
    const nonOpStart = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: "agent:planner:main",
        readEntry: () => undefined,
        byPerson: false,
        requestedHarness: "antigravity",
      },
      { initialize: vi.fn(async () => {}), store: restingStore },
    );
    expect(nonOpStart.kind).toBe("refused");
    if (nonOpStart.kind === "refused") {
      expect(nonOpStart.message).toContain("an available computer");
      expect(nonOpStart.message).not.toContain("box-alpha");
      expect(nonOpStart.message).not.toContain("home-a");
    }

    // 2) openHarnessAgentChat with byPerson: false on a bound-session resume refusal hides computer & home names.
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [],
    });
    const boundKey = "agent:planner:acp:33333333-3333-4333-8333-333333333333";
    const created = createSessionTarget({
      sessionKey: boundKey,
      agentId: "planner",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "box-alpha", nodeId: NODE_A },
      signIn: { home: "home-a" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      throw new Error("expected valid session target");
    }
    const resumeBound = (byPerson: boolean) =>
      openHarnessAgentChat(
        {
          cfg,
          sessionKey: boundKey,
          readEntry: () => ({
            sessionId: "sess-bound",
            updatedAt: liveNow,
            acp: {
              agent: "antigravity",
              backend: "arc",
              runtimeSessionName: boundKey,
              state: "idle",
              mode: "persistent",
              lastActivityAt: liveNow,
            },
            sessionTarget: created.target,
          }),
          byPerson,
        },
        { initialize: vi.fn(async () => {}), store: restingStore },
      );
    const startNew = (byPerson: boolean) =>
      openHarnessAgentChat(
        {
          cfg,
          sessionKey: "agent:planner:main",
          readEntry: () => undefined,
          byPerson,
          requestedHarness: "antigravity",
        },
        { initialize: vi.fn(async () => {}), store: { ...restingStore, usageStats: {} } },
      );
    const messageOf = async (opening: ReturnType<typeof openHarnessAgentChat>) => {
      const res = await opening;
      if (res.kind !== "refused") {
        throw new Error(`expected a refusal, got ${res.kind}`);
      }
      expect(res.message).not.toContain(NODE_A);
      return res.message;
    };
    const listSignIns = (harnessSignInRefs: string[]) =>
      writeAccountPool({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountOrder: [],
        strategy: { kind: "inherit" },
        harnessSignInRefs,
      });

    // Before the operator approved this agent on that computer: the access refusal on resume. A new chat of anyone else
    // is refused before it, with no computer in the words either.
    listSignIns([refA]);
    const hiddenAccessRefusal = await messageOf(resumeBound(false));
    expect(hiddenAccessRefusal).toContain("no folder sandbox on this computer");
    for (const hidden of [hiddenAccessRefusal, await messageOf(startNew(false))]) {
      expect(hidden).not.toContain("box-alpha");
      expect(hidden).not.toContain("home-a");
    }
    for (const shown of [await messageOf(resumeBound(true)), await messageOf(startNew(true))]) {
      expect(shown).toContain("no folder sandbox on box-alpha");
    }

    // Once approved: the pool refusal on resume.
    grantOrdinaryHarnessComputerConsent({
      agentId: "planner",
      nodeId: NODE_A,
      machine: "box-alpha",
      approvedBy: "operator",
    });
    listSignIns([]);
    const hiddenPoolRefusal = await messageOf(resumeBound(false));
    expect(hiddenPoolRefusal).toContain("sign-in on this computer");
    expect(hiddenPoolRefusal).not.toContain("box-alpha");
    expect(hiddenPoolRefusal).not.toContain("home-a");

    // 3) Reasons under redactSignInLocations strip raw sign-in ids from routing entries. An entry that names an account
    // is the last one tried.
    const tried = async (first: string) => {
      const redacted = await resolveSessionStartTarget({
        agentId: "planner",
        cfg,
        routingEntries: [`${first}[harness=antigravity]`, "anthropic/claude-sonnet-4-6@anthropic:work[harness=claude]"],
        redactSignInLocations: true,
        store: { ...restingStore, usageStats: {}, operatorDisabled: { [refA]: { setAt: liveNow - 1000 } } },
        now: liveNow,
      });
      if (redacted.kind !== "refused") {
        throw new Error("expected a refusal");
      }
      for (const hidden of [NODE_A, "home-a", "google-antigravity:", "anthropic:work"]) {
        expect(JSON.stringify([redacted.error, redacted.diagnostics])).not.toContain(hidden);
      }
      return redacted.diagnostics?.map((d) => d.entry);
    };
    expect(await tried(`antigravity/gemini-3-pro@${refA}`)).toEqual(["antigravity/gemini-3-pro"]);
    expect(await tried("antigravity/gemini-3-pro")).toEqual([
      "antigravity/gemini-3-pro",
      "anthropic/claude-sonnet-4-6",
    ]);

    // 4) Agent-initiated starts (forAgent) also show bare model refs in diagnostic entries.
    const forAgentRefused = await resolveSessionStartTarget({
      agentId: "planner",
      cfg,
      routingEntries: [
        "antigravity/gemini-3-pro[harness=antigravity]",
        "anthropic/claude-sonnet-4-6@anthropic:work[harness=claude]",
      ],
      forAgent: true,
      store: { ...restingStore, usageStats: {}, operatorDisabled: { [refA]: { setAt: liveNow - 1000 } } },
      now: liveNow,
    });
    expect(forAgentRefused.kind).toBe("refused");
    if (forAgentRefused.kind === "refused") {
      expect(forAgentRefused.diagnostics?.map((d) => d.entry)).toEqual([
        "antigravity/gemini-3-pro",
        "anthropic/claude-sonnet-4-6",
      ]);
      expect(JSON.stringify([forAgentRefused.error, forAgentRefused.diagnostics])).not.toContain("anthropic:work");
    }
  });

  it("hides computer and home names on a harness agent's bound resume and unpaired-computer refusals for non-operator callers while keeping names for the operator", async () => {
    const refA = machineSignInProfileId(NODE_A, "google-antigravity", "home-a");
    const liveNow = Date.now();
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-bound", "antigravity"),
      machine: "box-alpha",
      signInHome: "home-a",
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
      harnessSignInRefs: [],
    });
    writeAgentPool("coder-bound", "default");
    const boundKey = "agent:coder-bound:acp:44444444-4444-4444-8444-444444444444";
    const created = createSessionTarget({
      sessionKey: boundKey,
      agentId: "coder-bound",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "box-alpha", nodeId: NODE_A },
      signIn: { home: "home-a" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      throw new Error("expected valid session target");
    }
    const boundEntry = () => ({
      sessionId: "sess-harness-bound",
      updatedAt: liveNow,
      acp: {
        agent: "antigravity",
        backend: "arc",
        runtimeSessionName: boundKey,
        state: "idle" as const,
        mode: "persistent" as const,
        lastActivityAt: liveNow,
      },
      sessionTarget: created.target,
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [refA]: machineCred(NODE_A, { home: "home-a" }) },
    };

    // 1) Harness agent bound resume (open-chat.ts:585) with sign-in removed from pool, byPerson: false.
    const removedSignInNonOp = await openHarnessAgentChat(
      { cfg, sessionKey: boundKey, readEntry: boundEntry, byPerson: false },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(removedSignInNonOp.kind).toBe("refused");
    if (removedSignInNonOp.kind === "refused") {
      expect(removedSignInNonOp.message).toContain("on this computer");
      expect(removedSignInNonOp.message).not.toContain("box-alpha");
      expect(removedSignInNonOp.message).not.toContain("home-a");
    }

    // Operator (byPerson: true) still sees the computer name on the same refusal.
    const removedSignInOp = await openHarnessAgentChat(
      { cfg, sessionKey: boundKey, readEntry: boundEntry, byPerson: true },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(removedSignInOp.kind).toBe("refused");
    if (removedSignInOp.kind === "refused") {
      expect(removedSignInOp.message).toContain("box-alpha");
    }

    // 2) Harness agent moved to another computer (box-beta): bound resume hides computer & home names for byPerson: false.
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-bound", "antigravity"),
      machine: "box-beta",
      signInHome: "home-a",
    });
    const movedNonOp = await openHarnessAgentChat(
      { cfg, sessionKey: boundKey, readEntry: boundEntry, byPerson: false },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(movedNonOp.kind).toBe("refused");
    if (movedNonOp.kind === "refused") {
      expect(movedNonOp.message).not.toContain("box-alpha");
      expect(movedNonOp.message).not.toContain("box-beta");
      expect(movedNonOp.message).not.toContain("home-a");
    }
    const movedOp = await openHarnessAgentChat(
      { cfg, sessionKey: boundKey, readEntry: boundEntry, byPerson: true },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(movedOp.kind).toBe("refused");
    if (movedOp.kind === "refused") {
      expect(movedOp.message).toContain("box-alpha");
    }

    // 3) Agent's computer is no longer paired (place-for.ts): hides computer name for non-operator across open-chat and start doors.
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-bound", "antigravity"),
      machine: "retired-box",
      signInHome: "home-a",
    });
    const unpairedResumeNonOp = await openHarnessAgentChat(
      { cfg, sessionKey: boundKey, readEntry: boundEntry, byPerson: false },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(unpairedResumeNonOp.kind).toBe("refused");
    if (unpairedResumeNonOp.kind === "refused") {
      expect(unpairedResumeNonOp.message).toContain("no longer paired");
      expect(unpairedResumeNonOp.message).not.toContain("retired-box");
    }
    const unpairedStartNonOp = await openHarnessAgentChat(
      {
        cfg,
        sessionKey: "agent:coder-bound:acp:55555555-5555-4555-8555-555555555555",
        readEntry: () => undefined,
        byPerson: false,
      },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(unpairedStartNonOp.kind).toBe("refused");
    if (unpairedStartNonOp.kind === "refused") {
      expect(unpairedStartNonOp.message).toContain("no longer paired");
      expect(unpairedStartNonOp.message).not.toContain("retired-box");
    }
    const unpairedStartDoor = await resolveSessionStartTarget({
      agentId: "coder-bound",
      cfg,
      redactSignInLocations: true,
      store,
      now: liveNow,
    });
    expect(unpairedStartDoor.kind).toBe("refused");
    if (unpairedStartDoor.kind === "refused") {
      expect(unpairedStartDoor.error).toContain("no longer paired");
      expect(unpairedStartDoor.error).not.toContain("retired-box");
    }
    const unpairedOp = await openHarnessAgentChat(
      { cfg, sessionKey: boundKey, readEntry: boundEntry, byPerson: true },
      { initialize: vi.fn(async () => {}), store },
    );
    expect(unpairedOp.kind).toBe("refused");
    if (unpairedOp.kind === "refused") {
      expect(unpairedOp.message).toContain("retired-box");
    }
  });
});

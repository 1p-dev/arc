import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { CallGatewayOptions } from "../../gateway/call.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearGatewaySessionInputRuntime, setGatewaySessionInputRuntime } from "../../plugins/runtime/index.js";
import { createProject, linkEntity, setSessionProjectId, updateProject } from "../../projects/store.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { resolveActivePoolForContext } from "../routing/active-pool.js";
import { type PoolHarnessId, readAccountPool, writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { type InheritedOperatorPoolProof, setInheritedOperatorPoolProver } from "../routing/session-pool-rule.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import { startHarnessTeammate } from "../team-chat/start-harness.js";
import { setTeamChatDbPathForTests } from "../team-chat/thread-store.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { openHarnessAgentChat } from "./open-chat.js";
import { eligibleHarnessesForEntry, resolveSessionStartTarget } from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_HOME"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const MODEL = "anthropic/claude-opus-4-6";
const store: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:default": { type: "oauth", provider: "anthropic", access: "tok-d", expires: Date.now() + 3_600_000 },
    "anthropic:harness": { type: "oauth", provider: "anthropic", access: "tok-h", expires: Date.now() + 3_600_000 },
  },
  usageStats: {},
  accountPlace: { "anthropic:default": "routable", "anthropic:harness": "routable" },
};

let scratch = "";
let cfg: PlayerOneConfig = {};
let projectId = "";

const POOL_NAMES: Record<string, string> = {
  default: "Default Pool",
  "claude-pool": "Claude Code Pool",
  "other-pool": "Other Pool",
};

function writePool(id: string, accountOrder: string[], allowedHarnesses: PoolHarnessId[] | null): void {
  writeAccountPool({
    id,
    name: POOL_NAMES[id] ?? id,
    isDefault: id === "default",
    strategy: { kind: "inherit" },
    accountOrder,
    allowedHarnesses,
  });
}

/** Default Pool, and the pool Claude Code is bound to in Admin > Harnesses. */
function setPools(allowed: { default: PoolHarnessId[] | null; harness: PoolHarnessId[] | null }): void {
  writePool("default", ["anthropic:default"], allowed.default);
  writePool("claude-pool", ["anthropic:harness"], allowed.harness);
  writeHarnessPoolValue("claude", { poolId: "claude-pool", accounts: [] });
}

const payingPoolId = () => resolveActivePoolForContext({ agentId: "coder-a", projectId }).poolId;

const start = (extra: Partial<Parameters<typeof resolveSessionStartTarget>[0]> = {}) =>
  resolveSessionStartTarget(
    { agentId: "coder-a", cfg, poolScope: { projectId }, requestedHarness: "arc", store, ...extra },
    { familyHarnessesOf: () => ["claude"] },
  );

const arcRow = (entry?: string, accounts: AuthProfileStore = store) =>
  eligibleHarnessesForEntry(
    { cfg, agentId: "coder-a", projectId, store: accounts, ...(entry ? { entry } : {}) },
    { familyHarnessesOf: () => ["claude"] },
  ).harnesses.find((row) => row.harness === "arc");

const nativeKey = "agent:coder-a:chat:22222222-2222-4222-8222-222222222222";
const openChat = () => {
  const storePath = resolveStorePath(cfg.session?.store, { agentId: "coder-a" });
  return openHarnessAgentChat(
    {
      cfg,
      sessionKey: nativeKey,
      readEntry: () => SessionStore.get(storePath, nativeKey),
      byPerson: true,
      requestedHarness: "arc",
    },
    { initialize: async () => {}, store },
  );
};

const starterKey = "agent:main:main";

/** The starter's chat, in the test's project, on a pool the operator picked. */
async function putStarterOnPool(poolId: string, poolAssignedBy: "operator" | "inherited" = "operator"): Promise<void> {
  setSessionProjectId(starterKey, projectId);
  await SessionStore.upsert(resolveStorePath(cfg.session?.store, { agentId: "main" }), starterKey, {
    sessionId: "sid-starter",
    updatedAt: Date.now(),
    poolId,
    poolAssignedBy,
  });
}

/** `storedPoolId` is the pool the new chat's row is given. */
async function startTeammate(
  args: Record<string, unknown> = { project: projectId, runOn: "arc" },
): Promise<{ status?: string; error?: string; storedPoolId?: string }> {
  let storedPoolId: string | undefined;
  const unused = async () => {
    throw new Error("unused");
  };
  setGatewaySessionInputRuntime({
    deliver: async () => ({ deliveryId: "del-1", status: "queued" }),
    ensureTarget: unused,
    deliveryStatus: unused,
    cancel: unused,
  });
  const storePath = resolveStorePath(cfg.session?.store, { agentId: "coder-a" });
  const tool = createTeammateTool({
    agentSessionKey: starterKey,
    config: cfg,
    callGateway: async <T = Record<string, unknown>>(opts: CallGatewayOptions): Promise<T> => {
      if (opts.method === "sessions.patch") {
        const patch = opts.params as { key?: string; poolId?: string } | undefined;
        const key = String(patch?.key ?? "");
        storedPoolId ??= patch?.poolId;
        await SessionStore.upsert(storePath, key, { sessionId: "sid-arc", updatedAt: Date.now() });
      }
      return { ok: true } as T;
    },
  });
  const res = await tool.execute("tc-arc", {
    action: "start",
    agentId: "coder-a",
    title: "Start on Arc",
    message: "Run on Arc",
    ...args,
  });
  return { ...(res.details as { status?: string; error?: string }), storedPoolId };
}

beforeEach(async () => {
  closeRoutingStore();
  closePlayerOneDb();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "run-on-arc-paying-pool-"));
  const stateDir = path.join(scratch, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setTeamChatDbPathForTests(path.join(stateDir, "team-chat.db"));
  flushRouterCaches();
  cfg = {
    acp: { enabled: true },
    session: { store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main" }, { id: "coder-a" }] },
  };
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(cfg));
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  saveAuthProfileStore(store);
  await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
  projectId = createProject({ name: "No pool settings" }).id;
  linkEntity("agent", "coder-a", projectId);
  setSessionProjectId(nativeKey, projectId);
});

afterEach(() => {
  setInheritedOperatorPoolProver(undefined);
  clearGatewaySessionInputRuntime();
  setTeamChatDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("a harness agent's chat on Arc is checked on the pool that pays for it", () => {
  it("starts and resumes on every door when Default Pool allows Arc and the harness's pool does not", async () => {
    setPools({ default: ["arc"], harness: ["claude"] });
    expect(payingPoolId()).toBe("default");
    expect(await start()).toMatchObject({ kind: "native", settledPool: { poolId: "default" } });
    expect(arcRow()).toEqual({ harness: "arc", eligible: true });
    expect(await openChat()).toEqual({ kind: "opened" });
    expect(await openChat()).toEqual({ kind: "none" });
    const teammate = await startTeammate();
    expect(teammate.status, teammate.error).toBe("accepted");
  });

  it("refuses on every door when Default Pool does not allow Arc and the harness's pool does", async () => {
    setPools({ default: null, harness: ["arc", "claude"] });
    expect(await openChat()).toEqual({ kind: "opened" });
    setPools({ default: ["claude"], harness: ["arc", "claude"] });
    const refusal = 'Account pool "Default Pool" does not allow Arc';
    expect(await start()).toMatchObject({ kind: "refused", code: "pool_harness_not_allowed" });
    expect(arcRow()).toMatchObject({ eligible: false, reason: expect.stringContaining(refusal) });
    expect(await openChat()).toMatchObject({ kind: "refused", message: expect.stringContaining(refusal) });
    expect(await startTeammate()).toMatchObject({ status: "error", error: expect.stringContaining(refusal) });
  });

  it("looks for the model's account in the pool that pays", async () => {
    setPools({ default: null, harness: null });
    const entry = (account: string) => ({
      requestedHarness: undefined,
      routingEntries: [`${MODEL}@${account}[harness=arc]`],
    });
    expect(await start(entry("anthropic:default"))).toMatchObject({ kind: "native", entryModel: MODEL });
    expect(await start(entry("anthropic:harness"))).toMatchObject({ kind: "refused", code: "pool_no_usable_account" });
    expect(arcRow(MODEL)?.eligible).toBe(true);
  });

  it("serves a connected provider that has no stored account, and refuses one that is not connected", () => {
    setPools({ default: null, harness: null });
    cfg = {
      ...cfg,
      models: { providers: { "local-llm": { baseUrl: "http://127.0.0.1:9/v1", models: [] } } },
    } as PlayerOneConfig;
    expect(arcRow("local-llm/some-model")?.eligible).toBe(true);
    expect(arcRow("not-connected/some-model")).toMatchObject({ eligible: false, code: "pool_no_usable_account" });
  });

  it("ends the start at a named account that can't serve the model, and goes on when none is named", async () => {
    setPools({ default: null, harness: null });
    cfg = {
      ...cfg,
      models: { providers: { "local-llm": { baseUrl: "http://127.0.0.1:9/v1", models: [] } } },
    } as PlayerOneConfig;
    const next = `${MODEL}[harness=arc]`;
    for (const accountOrder of [["anthropic:default"], ["anthropic:default", "local-llm:config"]]) {
      writePool("default", accountOrder, null);
      for (const account of ["local-llm:config", "anthropic:default"]) {
        const named = `local-llm/some-model@${account}`;
        expect(arcRow(named)).toMatchObject({ eligible: false, code: "pool_no_usable_account" });
        const ended = await start({ requestedHarness: undefined, routingEntries: [`${named}[harness=arc]`, next] });
        expect(ended).toMatchObject({
          kind: "refused",
          code: "pool_no_usable_account",
          error: expect.stringContaining("names an account, so no later entry was tried in its place"),
        });
      }
    }
    const unnamed = "not-connected/some-model[harness=arc]";
    const wentOn = await start({ requestedHarness: undefined, routingEntries: [unnamed, next] });
    expect(wentOn).toMatchObject({ kind: "native", entryModel: MODEL });
  });

  it("reads a coding-plan model's account under the provider it shares accounts with, once the plan is connected", () => {
    setPools({ default: null, harness: null });
    const notConnected = cfg;
    const connected = {
      ...cfg,
      models: { providers: { "byteplus-plan": { baseUrl: "http://127.0.0.1:9/v1", models: [] } } },
    } as PlayerOneConfig;
    for (const provider of ["byteplus", "byteplus-plan"]) {
      const accounts: AuthProfileStore = {
        ...store,
        profiles: { ...store.profiles, "byteplus:key": { type: "api_key", provider, key: "fixture" } },
        accountPlace: { ...store.accountPlace, "byteplus:key": "routable" },
      };
      cfg = connected;
      writePool("default", ["anthropic:default"], null);
      expect(arcRow("byteplus-plan/some-model", accounts)).toMatchObject({
        eligible: false,
        code: "pool_no_usable_account",
      });
      writePool("default", ["anthropic:default", "byteplus:key"], null);
      expect(arcRow("byteplus-plan/some-model", accounts)?.eligible).toBe(true);
      const off = { "byteplus:key": { allowed: false, by: "operator" as const, at: "2026-12-01T00:00:00.000Z" } };
      expect(arcRow("byteplus-plan/some-model", { ...accounts, arcUse: off })).toMatchObject({
        eligible: false,
        code: "pool_no_usable_account",
      });
      // With no config row for the plan, only an account stored under the plan's own id serves it.
      cfg = notConnected;
      expect(arcRow("byteplus-plan/some-model", accounts)?.eligible).toBe(provider === "byteplus-plan");
    }
  });

  it("checks a teammate start on the pool taken over from its starter", async () => {
    setPools({ default: ["claude"], harness: ["arc", "claude"] });
    writePool("other-pool", ["anthropic:default"], ["arc"]);
    await putStarterOnPool("other-pool");
    const taken = await startTeammate({ runOn: "arc" });
    expect(taken, taken.error).toMatchObject({ status: "accepted", storedPoolId: "other-pool" });
    writeRoutingTable({
      rules: [
        {
          id: "coder-on-arc",
          when: [{ provider: "agent", value: "coder-a" }],
          use: { models: [`${MODEL}[harness=arc]`] },
        },
      ],
    });
    const routed = await startTeammate({});
    expect(routed, routed.error).toMatchObject({ status: "accepted", storedPoolId: "other-pool" });
    setPools({ default: null, harness: null });
    writePool("other-pool", ["anthropic:default"], ["claude"]);
    const refused = {
      status: "error",
      error: expect.stringContaining('Account pool "Other Pool" does not allow Arc'),
    };
    expect(await startTeammate({ runOn: "arc" })).toMatchObject(refused);
    const byRule = await startHarnessTeammate(
      { agentId: "coder-a", title: "Start by rule", message: "Run where the rule says" },
      { agentSessionKey: starterKey, config: cfg },
      {
        spawn: async () => {
          throw new Error("must not spawn");
        },
        drives: async () => true,
        mayStartHarness: async () => true,
        startOutsideRouting: async (_a, _o, fn) => ({ result: await fn() }),
        arcTeams: { read: () => undefined, write: async () => true },
        agentUse: { readFacts: async () => ({ kind: "untouched" }) },
        store,
      },
    );
    expect(byRule).toMatchObject(refused);
  });

  it("checks a teammate start on the starter's inherited pool once it is proven the operator's choice", async () => {
    setPools({ default: ["claude"], harness: ["claude"] });
    writePool("other-pool", ["anthropic:default"], ["arc"]);
    await putStarterOnPool("other-pool", "inherited");
    expect((await startTeammate({ runOn: "arc" })).status).toBe("error");
    setInheritedOperatorPoolProver({ prove: () => ({ kind: "proven" }) as InheritedOperatorPoolProof });
    const proven = await startTeammate({ runOn: "arc" });
    expect(proven, proven.error).toMatchObject({ status: "accepted", storedPoolId: "other-pool" });
  });

  it("checks a teammate start on the pool it names", async () => {
    setPools({ default: ["claude"], harness: ["claude"] });
    writePool("other-pool", ["anthropic:default"], ["arc"]);
    updateProject(projectId, { defaultPoolId: "default", allowedPools: ["default", "other-pool"] });
    const args = { project: projectId, runOn: "arc", poolId: "other-pool" };
    const named = await startTeammate(args);
    expect(named, named.error).toMatchObject({ status: "accepted", storedPoolId: "other-pool" });
    setPools({ default: null, harness: null });
    writePool("other-pool", ["anthropic:default"], ["claude"]);
    expect(await startTeammate(args)).toMatchObject({
      status: "error",
      error: expect.stringContaining('Account pool "Other Pool" does not allow Arc'),
    });
  });

  it("checks a teammate start on the pool of a project given by name", async () => {
    setPools({ default: ["claude"], harness: ["claude"] });
    writePool("other-pool", ["anthropic:default"], ["arc"]);
    updateProject(projectId, { defaultPoolId: "other-pool", allowedPools: ["other-pool"] });
    const args = { project: "No pool settings", runOn: "arc" };
    const named = await startTeammate(args);
    expect(named.status, named.error).toBe("accepted");
    setPools({ default: null, harness: null });
    writePool("other-pool", ["anthropic:default"], ["claude"]);
    expect(await startTeammate(args)).toMatchObject({
      status: "error",
      error: expect.stringContaining('Account pool "Other Pool" does not allow Arc'),
    });
  });

  it("reads an invalid allowed harnesses setting only from the pool that pays", async () => {
    setPools({ default: null, harness: null });
    const invalid = (poolId: string) => ({
      poolDeps: {
        readPool: (id: string) => {
          const pool = readAccountPool(id);
          return pool && id === poolId ? { ...pool, allowedHarnesses: [], allowedHarnessesError: "unreadable" } : pool;
        },
      },
    });
    const base = { agentId: "coder-a", cfg, poolScope: { projectId }, store };
    const refused = { kind: "refused", code: "pool_allowed_harnesses_invalid" };
    const onArc = { ...base, requestedHarness: "arc" as const };
    const onClaude = { ...base, requestedHarness: "claude" as const };
    expect(await resolveSessionStartTarget(onArc, invalid("claude-pool"))).toMatchObject({ kind: "native" });
    expect(await resolveSessionStartTarget(onClaude, invalid("claude-pool"))).toMatchObject(refused);
    expect(await resolveSessionStartTarget(onArc, invalid("default"))).toMatchObject(refused);
    expect(await resolveSessionStartTarget(onClaude, invalid("default"))).toMatchObject({ kind: "target" });
  });

  it("keeps the harness's own pool for the harness itself, and an agent's pool for both", async () => {
    setPools({ default: ["arc"], harness: ["claude"] });
    expect(await start({ requestedHarness: "claude" })).toMatchObject({
      kind: "target",
      target: { settledPool: { poolId: "claude-pool", source: "harness" } },
    });
    writeAgentPool("coder-a", "claude-pool");
    expect(payingPoolId()).toBe("claude-pool");
    expect(await start()).toMatchObject({ kind: "refused", code: "pool_harness_not_allowed" });
  });

  it("starts on Arc when the harness's own pool setting can't be read, and not on the harness", async () => {
    setPools({ default: null, harness: null });
    const deps = { poolDeps: { readHarnessRecordStrict: () => ({ status: "unavailable" as const, error: "locked" }) } };
    const base = { agentId: "coder-a", cfg, poolScope: { projectId }, store };
    expect(await resolveSessionStartTarget({ ...base, requestedHarness: "arc" }, deps)).toMatchObject({
      kind: "native",
      settledPool: { poolId: "default" },
    });
    expect(await resolveSessionStartTarget({ ...base, routingEntries: [`${MODEL}[harness=arc]`] }, deps)).toMatchObject(
      { kind: "native" },
    );
    for (const extra of [{ requestedHarness: "claude" as const }, { routingEntries: [MODEL] }]) {
      expect(await resolveSessionStartTarget({ ...base, ...extra }, deps)).toMatchObject({
        kind: "refused",
        code: "pool_unreadable",
      });
    }
  });
});

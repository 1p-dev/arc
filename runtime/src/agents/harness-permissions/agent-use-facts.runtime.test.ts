import { beforeEach, describe, expect, it, vi } from "vitest";
import kimiCodingPlugin from "../../../extensions/kimi-coding/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([kimiCodingPlugin]);

// What the agent-use rule reads of a harness agent's account (A-1127-11): the account on its computer for a harness
// whose sign-in hook declares the switch (not found reads as off), its pool's accounts otherwise, and nothing for a
// hook that declares none.

const world = vi.hoisted(() => ({
  row: undefined as undefined | { harness: string; machine: string | null },
  store: { version: 1, profiles: {} } as AuthProfileStore,
  storeFails: false,
  poolFails: false,
  list: [] as Array<{ profileId: string; needsOk?: true }>,
  anyPoolList: [] as Array<{ profileId: string; needsOk?: true }>,
  hook: undefined as undefined | Record<string, unknown>,
  askedEffective: [] as Array<Record<string, unknown>>,
  askedAnyPool: [] as Array<Record<string, unknown>>,
  resolvedScopes: [] as Array<Record<string, unknown>>,
}));

vi.mock("../agent-harness/store.js", () => ({ getAgentHarness: () => world.row }));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStore: () => {
    if (world.storeFails) {
      throw new Error("store fault");
    }
    return world.store;
  },
}));
vi.mock("../harnesses/sign-in.js", () => ({
  harnessSignIn: (harness: string) => (harness === "own-sign-in" ? world.hook : undefined),
  harnessSignIns: () => (world.hook ? [["own-sign-in", world.hook]] : []),
}));
vi.mock("../../machines/store.js", () => ({
  readMachine: (name: string) =>
    name === "Studio" ? { name: "Studio", kind: "sidekick", nodeId: "node-1" } : undefined,
}));
vi.mock("../../config/config.js", () => ({ loadConfig: () => ({}) }));
vi.mock("../../gateway/harness-pool/list-store.js", () => ({
  readHarnessPoolList: (params: Record<string, unknown>) => {
    world.askedAnyPool.push(params);
    if (world.poolFails) {
      throw new Error("Harness pool list unreadable");
    }
    return world.anyPoolList;
  },
}));
vi.mock("../../gateway/harness-pool/effective-pool.js", () => ({
  resolveHarnessScopeForSession: (params: Record<string, unknown>) => {
    world.resolvedScopes.push(params);
    return {
      ...(typeof params.agentId === "string" ? { agentId: params.agentId } : {}),
      ...(typeof params.projectId === "string" ? { projectId: params.projectId } : { projectId: "proj-from-session" }),
      ...(typeof params.sessionPoolId === "string" ? { sessionPoolId: params.sessionPoolId } : {}),
    };
  },
  readEffectiveHarnessListedAccounts: (params: Record<string, unknown>) => {
    world.askedEffective.push(params);
    if (world.poolFails) {
      throw new Error("Harness pool binding unreadable");
    }
    return world.list;
  },
}));

const { readHarnessAgentUseFacts } = await import("./agent-use-facts.runtime.js");

const HOOK = {
  provider: "google-antigravity",
  accountWords: "Google Antigravity account",
  agentUseSwitch: { default: "off" },
};
const machineAccount = {
  type: "machine",
  provider: "google-antigravity",
  nodeId: "node-1",
  status: "signed-in",
  statusAt: 1,
} as const;

describe("readHarnessAgentUseFacts", () => {
  beforeEach(() => {
    world.row = undefined;
    world.store = { version: 1, profiles: {} };
    world.list = [];
    world.anyPoolList = [];
    world.hook = HOOK;
    world.storeFails = false;
    world.poolFails = false;
    world.askedEffective = [];
    world.askedAnyPool = [];
    world.resolvedScopes = [];
  });

  it("reads a harness agent's own account it cannot read as off: no pool stands behind it", async () => {
    world.row = { harness: "own-sign-in", machine: "Studio" };
    world.storeFails = true;
    expect(await readHarnessAgentUseFacts("gem")).toEqual({
      kind: "fixed",
      accountWords: "Google Antigravity account",
      computer: "Studio",
      allowed: false,
    });
  });

  it("is untouched for an agent that is no harness agent", async () => {
    expect(await readHarnessAgentUseFacts("main")).toEqual({ kind: "untouched" });
  });

  it("reads the account on the agent's computer: on by its default, off once set", async () => {
    world.row = { harness: "own-sign-in", machine: "Studio" };
    world.store = { version: 1, profiles: { "google-antigravity:node-1": machineAccount } };
    expect(await readHarnessAgentUseFacts("gem")).toEqual({
      kind: "fixed",
      accountWords: "Google Antigravity account",
      computer: "Studio",
      allowed: true,
    });
    world.store = {
      ...world.store,
      agentUse: { "google-antigravity:node-1": { allowed: false, by: "operator", at: "2026-12-14T22:15:00.000Z" } },
    };
    expect(await readHarnessAgentUseFacts("gem")).toMatchObject({ kind: "fixed", allowed: false });
  });

  it("reads an account it cannot find as off", async () => {
    world.row = { harness: "own-sign-in", machine: "Studio" };
    expect(await readHarnessAgentUseFacts("gem")).toMatchObject({ kind: "fixed", allowed: false });
    world.row = { harness: "own-sign-in", machine: "Gone" };
    expect(await readHarnessAgentUseFacts("gem")).toMatchObject({ kind: "fixed", computer: "Gone", allowed: false });
  });

  it("leaves a harness whose sign-in hook declares no switch untouched", async () => {
    world.hook = { provider: "google-antigravity", accountWords: "Google Antigravity account" };
    world.row = { harness: "own-sign-in", machine: "Studio" };
    expect(await readHarnessAgentUseFacts("gem")).toEqual({ kind: "untouched" });
  });

  it("reads only the session's own resolved pool (never every pool) and skips accounts waiting for operator OK", async () => {
    world.row = { harness: "kimi", machine: null };
    world.store = {
      version: 1,
      profiles: {
        "kimi:plan": { type: "oauth", provider: "kimi", expires: 0 },
        "kimi:key": { type: "api_key", provider: "kimi" },
      },
    };
    world.list = [{ profileId: "kimi:plan" }, { profileId: "kimi:key", needsOk: true }];
    // The bundled catalogue gives Kimi's sign-ins off.
    expect(await readHarnessAgentUseFacts("coder", { sessionKey: "agent:coder:acp:run-1" })).toEqual({
      kind: "pooled",
      harness: "Kimi Code",
      anyAllowed: false,
    });
    expect(world.resolvedScopes).toEqual([{ sessionKey: "agent:coder:acp:run-1", agentId: "coder" }]);
    expect(world.askedEffective[0]).toMatchObject({
      harness: "kimi",
      scope: { agentId: "coder", projectId: "proj-from-session" },
    });

    world.list = [{ profileId: "kimi:plan" }, { profileId: "kimi:key" }];
    expect(await readHarnessAgentUseFacts("coder", { sessionKey: "agent:coder:acp:run-1" })).toMatchObject({
      kind: "pooled",
      anyAllowed: true,
    });
  });

  it("fails closed when the session's pool, project setting, or auth store cannot be read", async () => {
    world.row = { harness: "kimi", machine: null };
    world.poolFails = true;
    expect(await readHarnessAgentUseFacts("coder", { sessionKey: "agent:coder:acp:run-2" })).toEqual({
      kind: "pooled",
      harness: "Kimi Code",
      anyAllowed: false,
      unreadable: true,
    });

    world.poolFails = false;
    world.storeFails = true;
    expect(await readHarnessAgentUseFacts("coder", { sessionKey: "agent:coder:acp:run-2" })).toEqual({
      kind: "pooled",
      harness: "Kimi Code",
      anyAllowed: false,
      unreadable: true,
    });
  });

  it("is untouched for a pooled harness with nothing in its list", async () => {
    world.row = { harness: "kimi", machine: null };
    expect(await readHarnessAgentUseFacts("coder")).toEqual({ kind: "untouched" });
  });

  it("pins today's behaviour (known gap to be closed): keeps the any-pool check when neither session nor project is provided (teammate start)", async () => {
    world.row = { harness: "kimi", machine: null };
    world.store = {
      version: 1,
      profiles: {
        "kimi:plan": { type: "oauth", provider: "kimi", expires: 0 },
        "kimi:key": { type: "api_key", provider: "kimi" },
      },
    };
    // Session-scoped effective pool would have only the disallowed plan account,
    // while another project's pool has an allowed API key account.
    world.list = [{ profileId: "kimi:plan" }];
    world.anyPoolList = [{ profileId: "kimi:plan" }, { profileId: "kimi:key" }];

    // With no sessionKey and no projectId (teammate start), keeps any-pool check so a start in another
    // project is not wrongly refused against Default Project.
    expect(await readHarnessAgentUseFacts("coder")).toEqual({
      kind: "pooled",
      harness: "Kimi Code",
      anyAllowed: true,
    });
    expect(world.askedAnyPool).toHaveLength(1);
    expect(world.askedAnyPool[0]).toMatchObject({ harness: "kimi", anyPool: true });
    expect(world.askedEffective).toHaveLength(0);

    // Session-keyed doors keep the strict session-pool check.
    expect(await readHarnessAgentUseFacts("coder", { sessionKey: "agent:coder:acp:run-strict" })).toEqual({
      kind: "pooled",
      harness: "Kimi Code",
      anyAllowed: false,
    });
    expect(world.askedEffective).toHaveLength(1);
  });

  it("checks the session's target harness when context names one instead of the agent row's default harness", async () => {
    world.row = { harness: "claude", machine: null };
    world.store = {
      version: 1,
      profiles: {
        "openai-codex:plan": { type: "oauth", provider: "openai-codex", expires: 0 },
      },
    };
    world.list = [{ profileId: "openai-codex:plan" }];

    expect(
      await readHarnessAgentUseFacts("coder", {
        projectId: "proj-1",
        harness: "codex",
      }),
    ).toEqual({
      kind: "pooled",
      harness: "Codex",
      anyAllowed: true,
    });
    expect(world.askedEffective[0]).toMatchObject({ harness: "codex" });
  });
});

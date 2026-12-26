/**
 * harnesses.pool.add, .remove and .order: the Admin Harnesses page and the harness_pools tool edit a harness's own list
 * through them. An account that can bill goes in only with the operator's yes: their own add from the page is it, and
 * an agent's add (the runtime's own backend client) is refused, since the tool asks on a card instead.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { holdRunOperatorText } from "../../agents/run-operator-text.js";
import { NODE_SHELL_RUN_COMMAND } from "../../infra/node-commands.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import type { HarnessPoolEditDeps } from "../harness-pool/edits.js";
import type { HarnessPoolRecord } from "../harness-pool/list.js";
import { resetMachineQuotaCacheForTests, setCachedMachineQuotaEntry } from "../harness-pool/machine-quota-store.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import type { GatewayClient } from "./types.js";

const NOW = 1_800_000_000_000;
const world = vi.hoisted(() => ({
  records: new Map<string, unknown>(),
  extraProfiles: {} as Record<string, unknown>,
  otherProjects: new Map<string, { accountProject: string; harnessProject: string; unresolved?: true }>(),
  logs: [] as string[],
  mergedNodes: [] as NodeListNode[],
  sidekickComputers: [] as Array<{ computer: { nodeId: string; home?: string } }>,
}));
const settings = vi.hoisted(() => ({ write: vi.fn() }));
const logger = vi.hoisted(() => ({ debug: vi.fn() }));
const bindings = vi.hoisted(() => ({
  write: vi.fn((_harness: string, patch: Record<string, unknown>) => ({ accounts: [], ...patch })),
}));
vi.mock("../../logging/subsystem.js", () => {
  const logObj = {
    debug: logger.debug,
    info: (line: string) => world.logs.push(line),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logObj,
  };
  return { createSubsystemLogger: () => logObj };
});
vi.mock("../harness-pool/reporting-store.js", () => ({ writeHarnessSetting: settings.write }));
vi.mock("../harness-pool/pool-binding.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness-pool/pool-binding.js")>()),
  writeHarnessBinding: bindings.write,
}));
vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/routing/pools-store.js")>();
  return {
    ...real,
    readAccountPool: (id: string) =>
      id === "studio"
        ? { id: "studio", name: "Studio Pool", isDefault: false, accountOrder: [], strategy: { kind: "inherit" } }
        : real.readAccountPool(id),
  };
});

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("./nodes-merged.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./nodes-merged.js")>()),
  listMergedNodes: async () => world.mergedNodes,
}));
vi.mock("../../agents/harnesses/machine-sign-in-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harnesses/machine-sign-in-usage.js")>()),
  listHarnessSidekickComputers: () => world.sidekickComputers,
}));
vi.mock("../harness-pool/edits.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../harness-pool/edits.js")>();
  const baseProfiles = {
    "anthropic:work": { type: "oauth", provider: "anthropic", access: "t", refresh: "r", expires: NOW + 3_600_000 },
    "openai:key": { type: "api_key", provider: "openai", key: "sk-test" }, // secret-scan-ok: a test fixture
  };
  const deps: HarnessPoolEditDeps = {
    store: () =>
      ({
        version: 1,
        profiles: { ...baseProfiles, ...world.extraProfiles },
      }) as unknown as AuthProfileStore,
    now: () => NOW,
    read: (harness) => world.records.get(harness) as HarnessPoolRecord | undefined,
    write: (harness, record) => world.records.set(harness, record),
    familyHarnessesOf: (provider) => (provider === "anthropic" ? ["claude"] : []),
    belongsElsewhere: () => (profileId) => world.otherProjects.has(profileId),
    resolveOtherProject: (_poolId, profileId) => world.otherProjects.get(profileId),
  };
  return { ...real, defaultHarnessPoolEditDeps: () => deps };
});

const { harnessesHandlers } = await import("./harnesses.js");

function client(id: string, displayName: string, scopes?: string[]): GatewayClient {
  return {
    connect: {
      role: "operator",
      ...(scopes ? { scopes } : {}),
      client: { id, displayName, version: "1", platform: "test", mode: "ui" },
    },
  } as GatewayClient;
}
const operatorUi = client("player-one-control-ui", "Player One", [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE]);
// The harness_pools tool connects over the loopback, as the runtime's backend client.
const agentTool = client("gateway-client", "agent");

async function send(method: string, who: GatewayClient, params: Record<string, unknown>) {
  const respond = vi.fn();
  await harnessesHandlers[method]?.({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { message: string }?];
}

const listed = () => (world.records.get("claude") as HarnessPoolRecord | undefined)?.accounts;

describe("harnesses.pool edits: who may put an account that bills in a harness's list", () => {
  beforeEach(() => {
    world.records.clear();
    world.extraProfiles = {};
    world.otherProjects.clear();
    world.logs.length = 0;
  });

  it("refuses an agent's add of an account that can bill, and writes nothing", async () => {
    const [ok, payload, error] = await send("harnesses.pool.add", agentTool, {
      harness: "claude",
      profileId: "openai:key",
    });

    expect(ok).toBe(false);
    expect(payload).toMatchObject({ code: "needs_yes", phrase: "pay_per_use" });
    expect(error?.message).toMatch(/operator's yes/);
    expect(world.records.has("claude")).toBe(false);
  });

  it("takes the operator's add from the page as their yes, kept beside the account", async () => {
    const [ok] = await send("harnesses.pool.add", operatorUi, { harness: "claude", profileId: "openai:key" });

    expect(ok).toBe(true);
    // Only the account it adds is stored: the plan account that joined by itself still sits ahead of it unstored.
    expect(listed()).toEqual([
      {
        profileId: "openai:key",
        yes: { at: NOW, via: "page", phrase: "pay_per_use", fingerprint: expect.stringMatching(/^key:[0-9a-f]{16}$/) },
      },
    ]);
  });

  it("refuses the operator's add when the account bills another way than the page showed them", async () => {
    const [ok, payload] = await send("harnesses.pool.add", operatorUi, {
      harness: "claude",
      profileId: "openai:key",
      phrase: "plan_can_cost_extra",
    });

    expect(ok).toBe(false);
    expect(payload).toMatchObject({ code: "changed" });
    expect(world.records.has("claude")).toBe(false);
  });

  it("lets an agent add an account that cannot bill, take one out and set the order", async () => {
    await send("harnesses.pool.add", operatorUi, { harness: "claude", profileId: "openai:key" });

    expect((await send("harnesses.pool.order", agentTool, { harness: "claude", order: ["openai:key"] }))[0]).toBe(true);
    expect(listed()?.map((entry) => entry.profileId)).toEqual(["openai:key", "anthropic:work"]);
    expect(
      (await send("harnesses.pool.remove", agentTool, { harness: "claude", profileId: "anthropic:work" }))[0],
    ).toBe(true);
    expect(
      (await send("harnesses.pool.add", agentTool, { harness: "claude", profileId: "anthropic:work", position: 0 }))[0],
    ).toBe(true);
    expect(listed()?.map((entry) => entry.profileId)).toEqual(["anthropic:work", "openai:key"]);
  });

  it("leaves it to the operator to move an account that can bill ahead of one of its provider that cannot", async () => {
    world.extraProfiles = { "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant" } }; // secret-scan-ok: a test fixture
    await send("harnesses.pool.add", operatorUi, { harness: "claude", profileId: "anthropic:key" });
    const before = structuredClone(listed());
    const refusal = {
      code: "bills_first",
      ahead: ["anthropic:key"],
      accounts: [{ profileId: "anthropic:key", phrase: "pay_per_use" }, { profileId: "anthropic:work" }],
      before: ["anthropic:work", "anthropic:key"],
    };

    const order = { harness: "claude", order: ["anthropic:key"] };
    const [orderOk, orderPayload] = await send("harnesses.pool.order", agentTool, order);
    expect(orderOk).toBe(false);
    expect(orderPayload).toMatchObject(refusal);
    // An add that moves an account already in the list is judged the same way.
    const move = { harness: "claude", profileId: "anthropic:key", position: 0 };
    const [moveOk, movePayload] = await send("harnesses.pool.add", agentTool, move);
    expect(moveOk).toBe(false);
    expect(movePayload).toMatchObject(refusal);
    expect(listed()).toEqual(before);

    expect((await send("harnesses.pool.order", operatorUi, order))[0]).toBe(true);
    expect(listed()?.map((entry) => entry.profileId)).toEqual(["anthropic:key", "anthropic:work"]);
    // Back again puts nothing that can bill ahead, so an agent may.
    const back = { harness: "claude", order: ["anthropic:work", "anthropic:key"] };
    expect((await send("harnesses.pool.order", agentTool, back))[0]).toBe(true);

    // On an Account Pool the harness reads the pool's order, so this list's asks nothing.
    world.records.set("claude", { ...(world.records.get("claude") as HarnessPoolRecord), poolId: "studio" });
    expect((await send("harnesses.pool.order", agentTool, order))[0]).toBe(true);
  });

  it("lets an agent take out a plan account while one of its provider that can bill stays", async () => {
    world.extraProfiles = { "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant" } }; // secret-scan-ok: a test fixture
    await send("harnesses.pool.add", operatorUi, { harness: "claude", profileId: "anthropic:key" });
    const work = { harness: "claude", profileId: "anthropic:work" };
    expect((await send("harnesses.pool.remove", agentTool, work))[0]).toBe(true);
    expect((world.records.get("claude") as HarnessPoolRecord).out).toEqual(["anthropic:work"]);
    const key = { harness: "claude", profileId: "anthropic:key" };
    expect((await send("harnesses.pool.remove", agentTool, key))[0]).toBe(true);
  });

  it("refuses a name that is not a harness's, and an edit with no account", async () => {
    expect((await send("harnesses.pool.add", operatorUi, { harness: "Claude Code", profileId: "x" }))[0]).toBe(false);
    expect((await send("harnesses.pool.remove", operatorUi, { harness: "claude" }))[0]).toBe(false);
    expect((await send("harnesses.pool.order", operatorUi, { harness: "claude", order: "x" }))[0]).toBe(false);
  });

  it("keeps the harness's reporting settings through an edit of its accounts", async () => {
    world.records.set("claude", { accounts: [], reporting: "off", connectors: "on" });
    await send("harnesses.pool.add", operatorUi, { harness: "claude", profileId: "anthropic:work" });
    expect(world.records.get("claude")).toMatchObject({ reporting: "off", connectors: "on" });
  });

  it("refuses an operator add of another project's plan account until confirmed, then writes yes with via=page and logs it", async () => {
    world.extraProfiles = {
      "anthropic:beta": {
        type: "oauth",
        provider: "anthropic",
        access: "t-beta",
        refresh: "r",
        expires: NOW + 3_600_000,
        metadata: { displayName: "Beta Plan" },
      },
    };
    world.otherProjects.set("anthropic:beta", { accountProject: "Beta", harnessProject: "Alpha" });

    const [firstOk, firstPayload, firstError] = await send("harnesses.pool.add", operatorUi, {
      harness: "claude",
      profileId: "anthropic:beta",
    });
    expect(firstOk).toBe(false);
    expect(firstPayload).toMatchObject({
      code: "harness_pool_account_in_other_project",
      otherProject: "Beta",
      harnessProject: "Alpha",
      phrase: "in_your_plan",
      provider: "anthropic",
      label: "Beta Plan",
    });
    expect(firstError?.message).toContain("Beta");
    expect(firstError?.message).toContain("Alpha");
    expect(world.records.has("claude")).toBe(false);

    // Non-boolean confirmOtherProject is rejected at the boundary.
    const [badConfirm] = await send("harnesses.pool.add", operatorUi, {
      harness: "claude",
      profileId: "anthropic:beta",
      confirmOtherProject: "yes",
    });
    expect(badConfirm).toBe(false);
    expect(world.records.has("claude")).toBe(false);

    // Explicit confirmOtherProject: true succeeds, records via=page, and logs.
    const [confirmedOk, confirmedPayload] = await send("harnesses.pool.add", operatorUi, {
      harness: "claude",
      profileId: "anthropic:beta",
      confirmOtherProject: true,
    });
    expect(confirmedOk).toBe(true);
    // Stored, but said to be another project's: a harness uses only its own pool's accounts.
    expect(confirmedPayload).toMatchObject({ ok: true, changed: true, inOtherProject: true });
    expect(listed()?.at(-1)).toEqual({
      profileId: "anthropic:beta",
      yes: { at: NOW, via: "page", phrase: "in_your_plan", otherProject: "Beta" },
    });
    expect(world.logs.some((line) => line.includes("evt=harness-pool-edited") && line.includes("Beta"))).toBe(true);
  });

  it("refuses a non-operator (agent) add of another project's plan account even if confirmOtherProject is passed, and blocks insertion via order", async () => {
    world.extraProfiles = {
      "anthropic:beta": {
        type: "oauth",
        provider: "anthropic",
        access: "t-beta",
        refresh: "r",
        expires: NOW + 3_600_000,
        metadata: { displayName: "Beta Plan" },
      },
    };
    world.otherProjects.set("anthropic:beta", { accountProject: "Beta", harnessProject: "Alpha" });

    const [ok, payload, error] = await send("harnesses.pool.add", agentTool, {
      harness: "claude",
      profileId: "anthropic:beta",
      confirmOtherProject: true,
    });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({
      code: "harness_pool_account_in_other_project",
      phrase: "in_your_plan",
    });
    // Non-operator refusal payload and message stay neutral and never leak the other project's name.
    expect(payload).not.toHaveProperty("otherProject");
    expect(payload).not.toHaveProperty("harnessProject");
    expect(error?.message).not.toContain("Beta");
    expect(error?.message).toMatch(/another project/i);
    // Nor the account's name, provider or credential fingerprint: the tool reads what its card needs in the gateway.
    expect(payload).not.toHaveProperty("label");
    expect(payload).not.toHaveProperty("provider");
    expect(error?.message).not.toContain("Beta Plan");
    expect(world.records.has("claude")).toBe(false);

    // Another project's account that bills: no fingerprint either.
    world.extraProfiles["openai:beta-key"] = { type: "api_key", provider: "openai", key: "sk-beta" }; // secret-scan-ok: a test fixture
    world.otherProjects.set("openai:beta-key", { accountProject: "Beta", harnessProject: "Alpha" });
    const [keyOk, keyPayload] = await send("harnesses.pool.add", agentTool, {
      harness: "claude",
      profileId: "openai:beta-key",
    });
    expect(keyOk).toBe(false);
    expect(keyPayload).toMatchObject({ code: "harness_pool_account_in_other_project", phrase: "pay_per_use" });
    expect(keyPayload).not.toHaveProperty("fingerprint");
    expect(keyPayload).not.toHaveProperty("provider");
    expect(keyPayload).not.toHaveProperty("label");
    // The operator's own refusal still names them, for the page.
    const [, operatorKeyPayload] = await send("harnesses.pool.add", operatorUi, {
      harness: "claude",
      profileId: "openai:beta-key",
    });
    expect(operatorKeyPayload).toMatchObject({ provider: "openai", fingerprint: expect.stringMatching(/^key:/) });

    // Sibling writer harnesses.pool.order cannot insert another project's account either.
    const [orderOk, orderPayload] = await send("harnesses.pool.order", agentTool, {
      harness: "claude",
      order: ["anthropic:beta"],
    });
    expect(orderOk).toBe(false);
    expect(orderPayload).toMatchObject({ code: "invalid" });
    expect(world.records.has("claude")).toBe(false);
  });

  it("fails closed on harnesses.pool.add when an account's project cannot be resolved", async () => {
    world.extraProfiles = {
      "anthropic:orphan": {
        type: "oauth",
        provider: "anthropic",
        access: "t-orphan",
        refresh: "r",
        expires: NOW + 3_600_000,
      },
    };
    world.otherProjects.set("anthropic:orphan", {
      accountProject: "an unresolved project",
      harnessProject: "Alpha",
      unresolved: true,
    });

    const [ok, payload] = await send("harnesses.pool.add", operatorUi, {
      harness: "claude",
      profileId: "anthropic:orphan",
    });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({
      code: "harness_pool_account_in_other_project",
      unresolvedProject: true,
    });
    expect(world.records.has("claude")).toBe(false);
  });
});

describe("harnesses.settings.set", () => {
  beforeEach(() => {
    settings.write.mockClear();
    bindings.write.mockClear();
    logger.debug.mockClear();
  });

  it("sets reporting and Claude Code's connectors, or puts one back on its default", async () => {
    expect(
      (await send("harnesses.settings.set", operatorUi, { harness: "claude", setting: "reporting", value: "off" }))[0],
    ).toBe(true);
    expect(settings.write).toHaveBeenLastCalledWith("claude", "reporting", "off");
    expect(
      (
        await send("harnesses.settings.set", operatorUi, { harness: "claude", setting: "connectors", value: "default" })
      )[0],
    ).toBe(true);
    expect(settings.write).toHaveBeenLastCalledWith("claude", "connectors", "default");
  });

  it("sets Mode 1 poolId and routingProfile on endpoint-routed harnesses and rejects Mode 2 fields", async () => {
    const [ok, payload] = await send("harnesses.settings.set", operatorUi, {
      harness: "claude",
      poolId: "studio",
      routingProfile: "coding",
    });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      ok: true,
      harness: "claude",
      transportMode: "endpoint-routed",
      poolId: "studio",
      routingProfile: "coding",
    });
    expect(bindings.write).toHaveBeenCalledWith("claude", { poolId: "studio", routingProfile: "coding" });

    const [badMode] = await send("harnesses.settings.set", operatorUi, {
      harness: "claude",
      quotaHoldPercent: 5,
    });
    expect(badMode).toBe(false);
  });

  it("ignores defaultMachineId from old clients with ok, writes nothing, and logs one debug line", async () => {
    for (const [who, params] of [
      [operatorUi, { harness: "antigravity", defaultMachineId: "mac-studio" }],
      [operatorUi, { harness: "antigravity", defaultMachineId: null }],
      [operatorUi, { harness: "claude", defaultMachineId: "mac-studio" }],
      [agentTool, { harness: "antigravity", defaultMachineId: "mac-studio" }],
    ] as const) {
      logger.debug.mockClear();
      const [ok, payload] = await send("harnesses.settings.set", who, params);
      expect(ok).toBe(true);
      expect(payload).toEqual({
        ok: true,
        harness: params.harness,
        transportMode: params.harness === "antigravity" ? "machine-signed-in" : "endpoint-routed",
      });
      expect(payload).not.toHaveProperty("defaultMachineId");
      expect(logger.debug).toHaveBeenCalledTimes(1);
    }
    expect(bindings.write).not.toHaveBeenCalled();
    expect(settings.write).not.toHaveBeenCalled();

    // When sent alongside another valid field, ignores defaultMachineId (one debug line) and applies the rest.
    logger.debug.mockClear();
    const [okMixed, mixedPayload] = await send("harnesses.settings.set", operatorUi, {
      harness: "antigravity",
      defaultMachineId: "mac-studio",
      quotaHoldPercent: 5,
    });
    expect(okMixed).toBe(true);
    expect(mixedPayload).toMatchObject({
      ok: true,
      harness: "antigravity",
      transportMode: "machine-signed-in",
      quotaHoldPercent: 5,
    });
    expect(mixedPayload).not.toHaveProperty("defaultMachineId");
    expect(bindings.write).toHaveBeenCalledWith("antigravity", { quotaHoldPercent: 5 });
    expect(logger.debug).toHaveBeenCalledTimes(1);

    const [badPool] = await send("harnesses.settings.set", operatorUi, {
      harness: "antigravity",
      poolId: "studio",
    });
    expect(badPool).toBe(false);
  });

  it("refuses a setting a harness does not have, an unknown value, and a harness Arc does not define", async () => {
    const refused = async (params: Record<string, unknown>) =>
      (await send("harnesses.settings.set", operatorUi, params))[0];
    expect(await refused({ harness: "opencode", setting: "reporting", value: "off" })).toBe(false);
    expect(await refused({ harness: "codex", setting: "connectors", value: "off" })).toBe(false);
    expect(await refused({ harness: "claude", setting: "reporting", value: "maybe" })).toBe(false);
    expect(await refused({ harness: "cursor", setting: "reporting", value: "off" })).toBe(false);
    expect(settings.write).not.toHaveBeenCalled();
  });

  it("refuses non-operator loopback callers from mutating poolId, routingProfile, or quotaHoldPercent directly (Astra P2)", async () => {
    for (const patch of [
      { harness: "claude", poolId: "studio" },
      { harness: "claude", routingProfile: "coding" },
      { harness: "antigravity", quotaHoldPercent: 0 },
    ]) {
      const [ok, payload, error] = await send("harnesses.settings.set", agentTool, patch);
      expect(ok).toBe(false);
      expect(payload).toMatchObject({
        code: "needs_operator_confirmation",
        requiresConfirmation: true,
        harness: patch.harness,
      });
      expect(error?.message).toMatch(/confirmation card/i);
    }
    expect(bindings.write).not.toHaveBeenCalled();
  });

  it("allows operators to set or disable quotaHoldPercent on Mode 2 harnesses and rejects invalid values or Mode 1 harnesses", async () => {
    const [okOff, offPayload] = await send("harnesses.settings.set", operatorUi, {
      harness: "antigravity",
      quotaHoldPercent: 0,
    });
    expect(okOff).toBe(true);
    expect(offPayload).toMatchObject({ ok: true, harness: "antigravity", quotaHoldPercent: 0 });
    expect(bindings.write).toHaveBeenCalledWith("antigravity", { quotaHoldPercent: 0 });

    const [okReset, resetPayload] = await send("harnesses.settings.set", operatorUi, {
      harness: "antigravity",
      quotaHoldPercent: null,
    });
    expect(okReset).toBe(true);
    expect(resetPayload).toMatchObject({ ok: true, harness: "antigravity", quotaHoldPercent: 3 });

    expect((await send("harnesses.settings.set", operatorUi, { harness: "claude", quotaHoldPercent: 5 }))[0]).toBe(
      false,
    );
    expect(
      (await send("harnesses.settings.set", operatorUi, { harness: "antigravity", quotaHoldPercent: 99 }))[0],
    ).toBe(false);
    expect(
      (await send("harnesses.settings.set", operatorUi, { harness: "antigravity", quotaHoldPercent: -1 }))[0],
    ).toBe(false);
  });

  it("restricts reporting and connectors changes to owner operators or a loopback tool call for an operator-text run", async () => {
    const writeOnlyDevice = client("player-one-control-ui", "WriteOnly", [READ_SCOPE, WRITE_SCOPE]);
    const nonOwnerApp = {
      ...client("player-one-control-ui", "App", [READ_SCOPE, WRITE_SCOPE]),
      internal: { app: { source: "workspace", name: "other-app", mintedByOwner: false } },
    } as unknown as GatewayClient;
    const loopbackTool = client("gateway-client", "Player One Internal Network", [
      ADMIN_SCOPE,
      READ_SCOPE,
      WRITE_SCOPE,
    ]);

    for (const caller of [writeOnlyDevice, nonOwnerApp, agentTool, loopbackTool]) {
      const [ok, payload] = await send("harnesses.settings.set", caller, {
        harness: "claude",
        setting: "connectors",
        value: "on",
      });
      expect(ok).toBe(false);
      expect(payload).toMatchObject({ code: "operator_only" });

      const [mixedOk, mixedPayload] = await send("harnesses.settings.set", caller, {
        harness: "claude",
        routingProfile: null,
        setting: "connectors",
        value: "on",
      });
      expect(mixedOk).toBe(false);
      expect(mixedPayload).toMatchObject({
        code: "needs_operator_confirmation",
        requiresConfirmation: true,
        harness: "claude",
      });
    }
    expect(bindings.write).not.toHaveBeenCalled();
    expect(settings.write).not.toHaveBeenCalled();

    const release = holdRunOperatorText("run-op-setting", "Turn connectors on.");
    try {
      const [ok] = await send("harnesses.settings.set", loopbackTool, {
        harness: "claude",
        setting: "connectors",
        value: "on",
        requestedRunId: "run-op-setting",
      });
      expect(ok).toBe(true);
      expect(settings.write).toHaveBeenCalledWith("claude", "connectors", "on");
    } finally {
      release();
    }
  });
});

describe("harnesses.quota.get and harnesses.quota.refresh (T-1214)", () => {
  beforeEach(() => {
    resetMachineQuotaCacheForTests();
    world.mergedNodes = [];
    world.sidekickComputers = [];
  });

  it("returns cached per-group quota and hold status via harnesses.quota.get", async () => {
    const now = Date.now();
    setCachedMachineQuotaEntry("antigravity", "node-pc-1", {
      status: "ok",
      observedAt: now - 30_000,
      readAt: now - 30_000,
      nextRefreshAt: now + 4 * 60_000,
      groups: [
        {
          id: "gemini",
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 0.02,
              remainingPercent: 2,
              usedPercent: 98,
              resetAt: now + 3_600_000,
            },
          ],
        },
      ],
    });
    const [ok, payload] = await send("harnesses.quota.get", operatorUi, {
      harness: "antigravity",
      nodeId: "node-pc-1",
    });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      harness: "antigravity",
      hold: { thresholdPercent: 3 },
      machines: [
        {
          nodeId: "node-pc-1",
          quota: {
            status: "ok",
            startHold: { thresholdPercent: 3, heldGroups: ["Gemini Models"] },
          },
        },
      ],
    });
  });

  it("returns not_reported when no reading exists and rejects invalid harness names", async () => {
    const [ok, payload] = await send("harnesses.quota.get", operatorUi, {
      harness: "antigravity",
      nodeId: "node-unknown",
    });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      harness: "antigravity",
      machines: [{ nodeId: "node-unknown", quota: { status: "not_reported" } }],
    });

    const [bad] = await send("harnesses.quota.refresh", operatorUi, { harness: "not-a-harness" });
    expect(bad).toBe(false);

    for (const method of ["harnesses.quota.get", "harnesses.quota.refresh"] as const) {
      const [desktopOk, , desktopErr] = await send(method, operatorUi, {
        harness: "antigravity",
        storeId: "desktop",
      });
      expect(desktopOk).toBe(false);
      expect(desktopErr?.message).toContain("desktop_store_forbidden");

      const [arbitraryOk, , arbitraryErr] = await send(method, operatorUi, {
        harness: "antigravity",
        storeId: "a",
      });
      expect(arbitraryOk).toBe(false);
      expect(arbitraryErr?.message).toContain("invalid storeId");
    }
  });

  it("keeps harnesses.quota.get readable for software and non-owner app callers with sign-in details redacted, and restricts refreshes to owner operators", async () => {
    world.mergedNodes = [
      {
        nodeId: "node-secret",
        displayName: "Studio PC",
        platform: "linux",
        paired: true,
        connected: true,
        commands: [NODE_SHELL_RUN_COMMAND],
      },
    ];
    world.sidekickComputers = [{ computer: { nodeId: "node-secret", home: "pat" } }];
    const softwareClient = {
      ...client("player-one-control-ui", "Software", [READ_SCOPE]),
      internal: { platformCaller: { actor: "svc" } },
    } as unknown as GatewayClient;
    const nonOwnerApp = {
      ...client("player-one-control-ui", "App", [READ_SCOPE, WRITE_SCOPE]),
      internal: { app: { source: "workspace", name: "other-app", mintedByOwner: false } },
    } as unknown as GatewayClient;
    const readOnlyDevice = client("player-one-control-ui", "ReadOnly", [READ_SCOPE]);

    for (const caller of [softwareClient, nonOwnerApp]) {
      const [getOk, getPayload] = await send("harnesses.quota.get", caller, {
        harness: "antigravity",
        nodeId: "node-secret",
      });
      expect(getOk).toBe(true);
      expect(getPayload).toMatchObject({ harness: "antigravity", machines: expect.any(Array) });
      const rows = (getPayload?.machines as Array<Record<string, unknown>>) ?? [];
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({ online: true, quota: expect.any(Object) });
        expect(row).not.toHaveProperty("nodeId");
        expect(row).not.toHaveProperty("home");
        expect(row).not.toHaveProperty("storeId");
        expect(row).not.toHaveProperty("displayName");
      }
      const serialized = JSON.stringify(getPayload);
      for (const redacted of ["node-secret", "Studio PC", "pat"]) {
        expect(serialized).not.toContain(redacted);
      }
    }

    for (const caller of [softwareClient, nonOwnerApp, agentTool, readOnlyDevice]) {
      const [quotaRefreshOk] = await send("harnesses.quota.refresh", caller, { harness: "antigravity" });
      expect(quotaRefreshOk).toBe(false);
      const [signInRefreshOk] = await send("harnesses.signIns.refresh", caller, { harness: "antigravity" });
      expect(signInRefreshOk).toBe(false);
    }

    for (const caller of [softwareClient, nonOwnerApp]) {
      expect((await send("harnesses.signIns.list", caller, { harness: "antigravity" }))[0]).toBe(false);
      expect((await send("harnesses.overview.get", caller, {}))[0]).toBe(false);
    }
  });
});

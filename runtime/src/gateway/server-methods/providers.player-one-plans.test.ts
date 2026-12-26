// Player One AI (A-1201-11) on the providers.* RPCs: the plan check RPC, the marker kept server-owned, and removing the
// plan accounts as a confirm (never a refusal). The check itself is tested in agents/providers/player-one-plans.test.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { ErrorCodes } from "../protocol/index.js";
import { providersHandlers } from "./providers.js";

const plans = vi.hoisted(() => ({
  runPlayerOnePlanCheck: vi.fn(async () => ({ status: "ok", plans: [], added: [], removed: [], rotated: [] })),
  usePlayerOnePlan: vi.fn(async () => ({ status: "ok", plans: [], added: ["trial"], removed: [], rotated: [] })),
  profiles: {} as Record<string, unknown>,
}));
vi.mock("../../agents/providers/player-one-plans.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/player-one-plans.js")>()),
  runPlayerOnePlanCheck: plans.runPlayerOnePlanCheck,
  usePlayerOnePlan: plans.usePlayerOnePlan,
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStore: () => ({ version: 1, profiles: plans.profiles }),
}));
const gate = vi.hoisted(() => ({
  disconnectGate: vi.fn(async (_from: string, _ack: unknown): Promise<unknown> => ({ go: true })),
}));
vi.mock("./disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./disconnect-references.js")>()),
  ...gate,
}));
const authProfiles = vi.hoisted(() => ({
  deleteForProvider: vi.fn(async () => {
    // As the real removal does: the accounts leave the store.
    const removedProfiles = Object.keys(plans.profiles);
    plans.profiles = {};
    return { status: "updated" as const, removedProfiles };
  }),
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: authProfiles.deleteForProvider,
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: async () => [],
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));

type RespondCall = [boolean, unknown?, { code: string | number; message: string; details?: unknown }?];

async function call(method: string, params: Record<string, unknown>): Promise<RespondCall | undefined> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall | undefined;
}

const CONFIRM_TEXT =
  "Player One AI is your only AI account. Once it is removed, only a local model or this computer's own cloud login, which bills per use, can still answer, if you have one. To bring it back, choose Use this plan on the Player One Provider card.";

describe("providers.* and Player One AI plans", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-plans-rpc-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    plans.profiles = { "player-one-provider:plan-trial": { type: "api_key", provider: "player-one-provider" } };
    plans.runPlayerOnePlanCheck.mockClear();
    plans.usePlayerOnePlan.mockClear();
    authProfiles.deleteForProvider.mockClear();
    gate.disconnectGate.mockReset().mockResolvedValue({ go: true });
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
        meta: { planCheck: { at: 1, outcome: "ok", trigger: "claim", okRevision: 10, removedPlanIds: ["pro"] } },
      },
      "connect",
    );
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("providers.plans.check runs the check on request and answers what it found", async () => {
    const answer = await call("providers.plans.check", {});
    expect(plans.runPlayerOnePlanCheck).toHaveBeenCalledWith({ trigger: "request" });
    expect(answer?.[0]).toBe(true);
    expect(answer?.[1]).toMatchObject({ status: "ok" });
  });

  it("providers.plans.use brings back the named plan and answers the check it ran", async () => {
    const answer = await call("providers.plans.use", { planId: "trial" });
    expect(plans.usePlayerOnePlan).toHaveBeenCalledWith("trial");
    expect(answer?.[0]).toBe(true);
    expect(answer?.[1]).toMatchObject({ status: "ok", added: ["trial"] });
  });

  it("providers.plans.use refuses a missing or unusable plan id, or anything else beside it", async () => {
    for (const params of [{}, { planId: "../../etc" }, { planId: 7 }, { planId: "trial", force: true }]) {
      const answer = await call("providers.plans.use", params);
      expect(answer?.[0]).toBe(false);
      expect(answer?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    }
    expect(plans.usePlayerOnePlan).not.toHaveBeenCalled();
  });

  it("removing Player One Provider with a plan account asks to confirm in plain words and removes nothing", async () => {
    const answer = await call("providers.delete", { id: "player-one-provider" });
    expect(answer?.[0]).toBe(false);
    expect(answer?.[2]).toMatchObject({
      code: "player_one_plan_remove_confirm",
      message: CONFIRM_TEXT,
      details: { planProfiles: ["player-one-provider:plan-trial"] },
    });
    expect(authProfiles.deleteForProvider).not.toHaveBeenCalled();
    expect(getProvider("player-one-provider")).toBeDefined();
  });

  it("carries the plan confirm on the references answer, so one confirm covers both", async () => {
    gate.disconnectGate.mockResolvedValue({
      go: false,
      payload: { error: "references_left", message: "2 chats", check: {} },
    });
    const answer = await call("providers.delete", { id: "player-one-provider" });
    expect(answer?.[0]).toBe(false);
    expect(answer?.[1]).toMatchObject({
      error: "references_left",
      playerOnePlan: { planProfiles: ["player-one-provider:plan-trial"], message: CONFIRM_TEXT },
    });
  });

  // Trust review of #774, P2-1: the row's deletion took the marker's handled revision with it, so old nudges ran again.
  it("on the confirmed call removes it and keeps the marker, with the removal added, on the row it leaves", async () => {
    const answer = await call("providers.delete", { id: "player-one-provider", confirmPlayerOnePlanRemove: true });
    expect(answer?.[0]).toBe(true);
    expect(authProfiles.deleteForProvider).toHaveBeenCalledOnce();
    const row = getProvider("player-one-provider");
    expect(row?.updatedBy).toBe("plan-check");
    expect(row?.meta?.planCheck).toEqual({
      at: 1,
      outcome: "ok",
      trigger: "claim",
      okRevision: 10,
      removedPlanIds: ["pro", "trial"],
    });
  });

  it("asks nothing extra for a provider with no plan account, and keeps the marker as it was", async () => {
    plans.profiles = { "player-one-provider:default": { type: "api_key", provider: "player-one-provider" } };
    const answer = await call("providers.delete", { id: "player-one-provider" });
    expect(answer?.[0]).toBe(true);
    expect(getProvider("player-one-provider")?.meta?.planCheck).toEqual({
      at: 1,
      outcome: "ok",
      trigger: "claim",
      okRevision: 10,
      removedPlanIds: ["pro"],
    });
  });

  // T-1207 two extensions: the marker lives on Player One Provider's row while the trial's accounts are Player One
  // Trial's. Removing Player One Provider (its key) asks no plan confirm and keeps both the marker and the trial.
  it("removing Player One Provider beside a trial account keeps the marker and the trial account", async () => {
    plans.profiles = {
      "player-one-trial:plan-trial": { type: "api_key", provider: "player-one-trial" },
      "player-one-provider:default": { type: "api_key", provider: "player-one-provider" },
    };
    authProfiles.deleteForProvider.mockImplementationOnce(async () => {
      delete plans.profiles["player-one-provider:default"];
      return { status: "updated" as const, removedProfiles: ["player-one-provider:default"] };
    });
    const answer = await call("providers.delete", { id: "player-one-provider" });
    expect(answer?.[0]).toBe(true);
    expect(Object.keys(plans.profiles)).toEqual(["player-one-trial:plan-trial"]);
    expect(getProvider("player-one-provider")?.meta?.planCheck).toEqual({
      at: 1,
      outcome: "ok",
      trigger: "claim",
      okRevision: 10,
      removedPlanIds: ["pro"],
    });
  });

  it("removing Player One Trial asks the plan confirm for its own accounts, and records the removal on the marker", async () => {
    plans.profiles = {
      "player-one-trial:plan-trial": { type: "api_key", provider: "player-one-trial" },
      "player-one-provider:default": { type: "api_key", provider: "player-one-provider" },
    };
    upsertProvider({ id: "player-one-trial", type: "player-one-trial", enabled: true, discovery: false }, "plan-check");
    const asked = await call("providers.delete", { id: "player-one-trial" });
    expect(asked?.[2]).toMatchObject({
      code: "player_one_plan_remove_confirm",
      details: { planProfiles: ["player-one-trial:plan-trial"] },
    });
    authProfiles.deleteForProvider.mockImplementationOnce(async () => {
      delete plans.profiles["player-one-trial:plan-trial"];
      return { status: "updated" as const, removedProfiles: ["player-one-trial:plan-trial"] };
    });
    const answer = await call("providers.delete", { id: "player-one-trial", confirmPlayerOnePlanRemove: true });
    expect(answer?.[0]).toBe(true);
    expect(getProvider("player-one-provider")?.meta?.planCheck).toMatchObject({ removedPlanIds: ["pro", "trial"] });
    expect(plans.profiles["player-one-provider:default"]).toBeDefined();
  });

  it("leaves no row behind for a Player One Provider that never had a marker", async () => {
    upsertProvider(
      { id: "player-one-provider", type: "player-one-provider", enabled: true, discovery: false },
      "connect",
    );
    plans.profiles = { "player-one-provider:default": { type: "api_key", provider: "player-one-provider" } };
    expect((await call("providers.delete", { id: "player-one-provider" }))?.[0]).toBe(true);
    expect(getProvider("player-one-provider")).toBeUndefined();
  });

  it("keeps the plan check marker server-owned: providers.set refuses it and keeps the stored one", async () => {
    const refused = await call("providers.set", {
      provider: { id: "player-one-provider", type: "player-one-provider", meta: { planCheck: { at: 9 } } },
    });
    expect(refused?.[0]).toBe(false);
    expect(refused?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(String(refused?.[2]?.message)).toContain("meta.planCheck is server-owned");

    const edited = await call("providers.set", {
      provider: { id: "player-one-provider", type: "player-one-provider", meta: { label: "mine" } },
    });
    expect(edited?.[0]).toBe(true);
    expect(getProvider("player-one-provider")?.meta).toMatchObject({ label: "mine", planCheck: { at: 1 } });
  });

  it("never sends a plan's real model to a client: providers.list and providers.get leave the marker's models out", async () => {
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
        meta: {
          label: "kept",
          planCheck: {
            at: 1,
            outcome: "ok",
            trigger: "claim",
            models: { trial: { ref: "anthropic/claude-haiku-5-5", tools: [] } },
          },
        },
      },
      "connect",
    );
    const listed = await call("providers.list", {});
    const got = await call("providers.get", { id: "player-one-provider" });
    for (const answer of [listed, got]) {
      expect(answer?.[0]).toBe(true);
      expect(JSON.stringify(answer?.[1])).not.toContain("haiku");
      expect(JSON.stringify(answer?.[1])).toContain('"outcome":"ok"');
    }
    expect(getProvider("player-one-provider")?.meta).toMatchObject({ planCheck: { models: { trial: {} } } });
  });
});

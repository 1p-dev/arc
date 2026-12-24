import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The harness_pools tool: the Admin Harnesses page's own runtime methods behind it, and an account that can bill put
 * in a harness's list only through the operator's yes on a card.
 */

const mocks = vi.hoisted(() => ({ request: vi.fn(), askForAccess: vi.fn() }));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (use: (client: { request: typeof mocks.request }) => unknown) =>
    use({ request: mocks.request }),
}));
vi.mock("./permission-request-tool.js", () => ({ askForAccess: mocks.askForAccess }));

const { createHarnessPoolsTool } = await import("./harness-pools.js");
const { holdRunOperatorText } = await import("../run-operator-text.js");
const { describeHarnessPoolChangeAsked } = await import("../../canon/permission-requests-harness-pool.js");
const { credentialIdentity } = await import("../../gateway/harness-pool/credential-identity.js");
const { applyHarnessPoolRequest } = await import("../../gateway/harness-pool/request.js");
const { describeHarnessPoolAccount } = await import("../../gateway/harness-pool/edits.js");
import type { HarnessPoolRequestChange } from "../../canon/permission-requests-harness-pool.js";
import type { HarnessPoolEditDeps } from "../../gateway/harness-pool/edits.js";
import type { HarnessPoolRecord } from "../../gateway/harness-pool/list.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const run = (params: Record<string, unknown>) =>
  createHarnessPoolsTool({ agentId: "main", sessionKey: "agent:main:main" }).execute("call-1", params);

const VIEW = {
  harness: "claude",
  pools: [{ provider: "anthropic" }],
  list: [
    {
      profileId: "anthropic:work",
      provider: "anthropic",
      label: "Work",
      phrase: "in_your_plan",
      canBill: false,
      family: true,
      served: true,
      state: "ready",
    },
  ],
  addable: [
    { profileId: "anthropic:home", provider: "anthropic", phrase: "in_your_plan", canBill: false, served: true },
    {
      profileId: "openai:key",
      provider: "openai",
      label: "OpenAI",
      phrase: "pay_per_use",
      canBill: true,
      served: false,
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "harnesses.pool.get") {
      return VIEW;
    }
    if (method === "harnesses.pool.add") {
      const profileId = typeof params?.profileId === "string" ? params.profileId : "";
      const known =
        VIEW.list.some((account) => account.profileId === profileId) ||
        VIEW.addable.some((account) => account.profileId === profileId);
      if (!known) {
        const err = Object.assign(new Error(`There is no account ${profileId}.`), {
          details: { code: "unknown_account" },
        });
        throw err;
      }
    }
    return { changed: true, list: VIEW.list };
  });
  mocks.askForAccess.mockResolvedValue({ ok: true, requestId: "req-1", question: "asks", message: "Asked." });
});

describe("the harness_pools tool", () => {
  it("lists a harness's accounts with how each bills, and what could be added", async () => {
    const result = (await run({ action: "list", harness: "claude" })) as Record<string, unknown>;

    expect(mocks.request).toHaveBeenCalledWith("harnesses.pool.get", { harness: "claude" });
    expect(result.list).toEqual([
      expect.objectContaining({ profileId: "anthropic:work", bills: "In your plan", state: "ready" }),
    ]);
    expect(result.addable).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profileId: "openai:key", bills: "Pay per use", served: false }),
      ]),
    );
  });

  it("says an account joined by itself only when it did, not for a stored plan account of the family (D-1214)", async () => {
    mocks.request.mockImplementation(async (method: string) =>
      method === "harnesses.pool.get"
        ? {
            ...VIEW,
            list: [
              { ...VIEW.list[0], profileId: "anthropic:stored" },
              { ...VIEW.list[0], profileId: "anthropic:joined", joined: true },
            ],
          }
        : {},
    );
    expect(await run({ action: "list", harness: "claude" })).toMatchObject({
      list: [
        { profileId: "anthropic:stored", joined: "added" },
        { profileId: "anthropic:joined", joined: "by itself (its family's plan account)" },
      ],
    });
  });

  it("adds an account that cannot bill at once, through the page's own method", async () => {
    await run({ action: "add", harness: "claude", profileId: "anthropic:home", position: 0 });

    expect(mocks.request).toHaveBeenCalledWith("harnesses.pool.add", {
      harness: "claude",
      profileId: "anthropic:home",
      position: 0,
    });
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("asks on a card to add an account that can bill, and adds nothing itself", async () => {
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      if (method === "harnesses.pool.add" && params?.profileId === "openai:key") {
        throw Object.assign(new Error("openai:key can bill, so it goes in only with the operator's yes."), {
          details: {
            code: "needs_yes",
            phrase: "pay_per_use",
            provider: "openai",
            label: "OpenAI",
          },
        });
      }
      return { changed: true, list: VIEW.list };
    });
    const result = (await run({ action: "add", harness: "claude", profileId: "openai:key" })) as Record<
      string,
      unknown
    >;

    expect(mocks.request).toHaveBeenCalledWith("harnesses.pool.add", {
      harness: "claude",
      profileId: "openai:key",
    });
    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: {
          kind: "harness-pool",
          harness: "claude",
          harnessLabel: "Claude Code",
          profileId: "openai:key",
          provider: "openai",
          label: "OpenAI",
          phrase: "pay_per_use",
        },
      }),
    );
    expect(result).toMatchObject({ asked: true, pending: true, bills: "Pay per use" });
    expect(String(result.note)).toMatch(/model chain names one of openai's models/);
  });

  it("raises one combined billing + other-project card via the RPC refusal for another project's billing account, applies cleanly on approval, and keeps the project name out of the agent payload", async () => {
    const betaKeyStore = {
      version: 1,
      profiles: {
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "t",
          refresh: "r",
          expires: 9_999_999_999_999,
        },
        "openai:beta-key": { type: "api_key", provider: "openai", key: "sk-beta-key" }, // secret-scan-ok: test fixture
      },
    } as unknown as AuthProfileStore;
    const betaFingerprint = credentialIdentity(betaKeyStore, "openai:beta-key");
    const records = new Map<string, HarnessPoolRecord>();
    const editDeps: HarnessPoolEditDeps = {
      store: () => betaKeyStore,
      now: () => 1_800_000_000_000,
      read: (harness) => records.get(harness),
      write: (harness, record) => records.set(harness, record),
      familyHarnessesOf: (provider) => (provider === "anthropic" ? ["claude"] : []),
      resolveOtherProject: (_poolId, profileId) =>
        profileId === "openai:beta-key" ? { accountProject: "Orion", harnessProject: "Alpha" } : undefined,
    };

    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return {
          ...VIEW,
          list: [
            ...VIEW.list,
            {
              profileId: "openai:beta-key",
              provider: "openai",
              label: "Orion OpenAI",
              phrase: "pay_per_use",
              canBill: true,
              family: false,
              served: false,
              state: "needs-ok",
              fingerprint: betaFingerprint,
            },
          ],
        };
      }
      if (method === "harnesses.pool.add" && params?.profileId === "openai:beta-key") {
        throw Object.assign(
          new Error("openai:beta-key belongs to another project and requires the operator's approval on a card."),
          {
            details: {
              code: "harness_pool_account_in_other_project",
              phrase: "pay_per_use",
              provider: "openai",
              label: "Orion OpenAI",
              fingerprint: betaFingerprint,
            },
          },
        );
      }
      return { changed: true, list: VIEW.list };
    });

    const tool = createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      resolveOtherProject: (_harness: string, profileId: string) =>
        profileId === "openai:beta-key" ? { accountProject: "Orion", harnessProject: "Alpha" } : undefined,
    });
    const result = (await tool.execute("call-1", {
      action: "add",
      harness: "claude",
      profileId: "openai:beta-key",
    })) as Record<string, unknown>;

    // Must hit the RPC rather than raising a pre-RPC billing-only card.
    expect(mocks.request).toHaveBeenCalledWith("harnesses.pool.add", {
      harness: "claude",
      profileId: "openai:beta-key",
    });
    expect(mocks.askForAccess).toHaveBeenCalledTimes(1);
    const raisedChange = mocks.askForAccess.mock.calls[0]?.[0]?.change as HarnessPoolRequestChange;
    expect(raisedChange).toMatchObject({
      kind: "harness-pool",
      harness: "claude",
      profileId: "openai:beta-key",
      phrase: "pay_per_use",
      fingerprint: betaFingerprint,
      code: "harness_pool_account_in_other_project",
      otherProject: "Orion",
      harnessProject: "Alpha",
    });
    // Operator's card names both projects and billing; agent payload stays neutral (no other project name).
    const cardDescription = describeHarnessPoolChangeAsked(raisedChange);
    expect(cardDescription).toContain("Orion");
    expect(cardDescription).toContain("Alpha");
    expect(cardDescription).toContain("bills per use");
    expect(result).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      code: "harness_pool_account_in_other_project",
      bills: "Pay per use",
    });
    expect(JSON.stringify(result)).not.toContain("Orion");
    expect(result).not.toHaveProperty("otherProject");
    expect(result).not.toHaveProperty("question");

    // Approving the single combined card succeeds and stores both billing fingerprint and otherProject.
    applyHarnessPoolRequest(raisedChange, editDeps);
    expect(records.get("claude")?.accounts.at(-1)).toEqual({
      profileId: "openai:beta-key",
      yes: {
        at: 1_800_000_000_000,
        via: "card",
        phrase: "pay_per_use",
        fingerprint: betaFingerprint,
        otherProject: "Orion",
      },
    });
  });

  it("takes an account out and sets the order through the page's own methods", async () => {
    await run({ action: "remove", harness: "claude", profileId: "anthropic:work" });
    await run({ action: "order", harness: "claude", order: ["anthropic:home", "anthropic:work"] });

    expect(mocks.request).toHaveBeenCalledWith("harnesses.pool.remove", {
      harness: "claude",
      profileId: "anthropic:work",
    });
    expect(mocks.request).toHaveBeenCalledWith("harnesses.pool.order", {
      harness: "claude",
      order: ["anthropic:home", "anthropic:work"],
    });
  });

  it("refuses a harness that is not a routing name, and an account it does not know", async () => {
    expect(await run({ action: "list", harness: "Claude Code" })).toMatchObject({ status: "error" });
    expect(await run({ action: "add", harness: "claude", profileId: "nobody" })).toMatchObject({ error: "not_found" });
  });

  it("raises a harness-pool approval card naming both projects while keeping the agent return neutral when adding another project's plan account", async () => {
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      if (method === "harnesses.pool.add" && params?.profileId === "anthropic:beta") {
        throw Object.assign(
          new Error("anthropic:beta belongs to another project and requires the operator's approval on a card."),
          {
            // The neutral refusal an agent gets: no name, provider or fingerprint of the account.
            details: { code: "harness_pool_account_in_other_project", phrase: "in_your_plan" },
          },
        );
      }
      return { changed: true, list: VIEW.list };
    });

    const tool = createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      resolveOtherProject: (_harness: string, profileId: string) =>
        profileId === "anthropic:beta"
          ? { accountProject: "Orion", harnessProject: "Alpha", accountPoolIds: ["orion"], harnessPoolId: "alpha" }
          : undefined,
      // Read in the gateway, as the tool runs there.
      describeAccount: (profileId: string) =>
        profileId === "anthropic:beta"
          ? { provider: "anthropic", label: "Orion Plan", phrase: "in_your_plan" as const }
          : undefined,
    });
    const result = (await tool.execute("call-1", {
      action: "add",
      harness: "claude",
      profileId: "anthropic:beta",
      position: 1,
    })) as Record<string, unknown>;

    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: expect.objectContaining({
          kind: "harness-pool",
          harness: "claude",
          harnessLabel: "Claude Code",
          profileId: "anthropic:beta",
          provider: "anthropic",
          label: "Orion Plan",
          phrase: "in_your_plan",
          position: 1,
          code: "harness_pool_account_in_other_project",
          otherProject: "Orion",
          harnessProject: "Alpha",
          otherPoolIds: ["orion"],
          harnessPoolId: "alpha",
        }),
      }),
    );
    expect(result).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      code: "harness_pool_account_in_other_project",
    });
    expect(JSON.stringify(result)).not.toContain("Orion");
    expect(result).not.toHaveProperty("otherProject");
    expect(result).not.toHaveProperty("harnessProject");
  });

  it("names a billing account of another project on its card from the gateway's own read when the neutral refusal names nothing, and the card applies", async () => {
    const store = {
      version: 1,
      profiles: {
        "anthropic:work": {
          type: "oauth",
          provider: "anthropic",
          access: "t",
          refresh: "r",
          expires: 9_999_999_999_999,
        },
        "openai:orion-key": { type: "api_key", provider: "openai", key: "sk-orion" }, // secret-scan-ok: test fixture
      },
    } as unknown as AuthProfileStore;
    const records = new Map<string, HarnessPoolRecord>();
    const resolveOtherProject = (_poolId: string | undefined, profileId: string) =>
      profileId === "openai:orion-key"
        ? { accountProject: "Orion", harnessProject: "Alpha", accountPoolIds: ["orion"], harnessPoolId: "default" }
        : undefined;
    // Not in the view (another project's account is not offered), so only the gateway's read can name it.
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      if (method === "harnesses.pool.add" && params?.profileId === "openai:orion-key") {
        throw Object.assign(new Error("openai:orion-key belongs to another project."), {
          details: { code: "harness_pool_account_in_other_project", phrase: "pay_per_use" },
        });
      }
      return { changed: true, list: VIEW.list };
    });
    const tool = createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      resolveOtherProject: (_harness, profileId) => resolveOtherProject(undefined, profileId),
      describeAccount: (profileId) =>
        Object.hasOwn(store.profiles, profileId) ? describeHarnessPoolAccount(store, profileId) : undefined,
    });

    await tool.execute("call-1", { action: "add", harness: "claude", profileId: "openai:orion-key" });
    const raised = mocks.askForAccess.mock.calls[0]?.[0]?.change as HarnessPoolRequestChange;
    expect(raised).toMatchObject({
      provider: "openai",
      phrase: "pay_per_use",
      fingerprint: credentialIdentity(store, "openai:orion-key"),
    });

    applyHarnessPoolRequest(raised, {
      store: () => store,
      now: () => 1_800_000_000_000,
      read: (harness) => records.get(harness),
      write: (harness, record) => records.set(harness, record),
      familyHarnessesOf: (provider) => (provider === "anthropic" ? ["claude"] : []),
      resolveOtherProject,
    });
    expect(records.get("claude")?.accounts.at(-1)).toMatchObject({
      profileId: "openai:orion-key",
      yes: { via: "card", otherProject: "Orion", fingerprint: credentialIdentity(store, "openai:orion-key") },
    });
  });

  it("says another project's account, once in the list, may never be used, rather than that it applies", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      return { changed: false, list: VIEW.list, inOtherProject: true };
    });
    const result = (await run({ action: "add", harness: "claude", profileId: "anthropic:home" })) as Record<
      string,
      unknown
    >;
    expect(result.note).toMatch(/another project/);
    expect(result.note).toMatch(/may never be used/);
    expect(result.note).not.toMatch(/applies from/);
  });

  it("raises a harness-pool approval card when the account's project cannot be resolved (fail closed)", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      if (method === "harnesses.pool.add") {
        throw Object.assign(
          new Error("anthropic:home belongs to another project and requires the operator's approval on a card."),
          {
            details: {
              code: "harness_pool_account_in_other_project",
              phrase: "in_your_plan",
              provider: "anthropic",
              label: "anthropic:home",
            },
          },
        );
      }
      return { changed: true, list: VIEW.list };
    });

    const tool = createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      resolveOtherProject: () => ({
        accountProject: "an unresolved project",
        harnessProject: "Alpha",
        unresolved: true,
        accountPoolIds: [],
        harnessPoolId: "alpha",
      }),
    });
    const result = (await tool.execute("call-1", {
      action: "add",
      harness: "claude",
      profileId: "anthropic:home",
    })) as Record<string, unknown>;

    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        change: expect.objectContaining({
          kind: "harness-pool",
          profileId: "anthropic:home",
          code: "harness_pool_account_in_other_project",
          otherProject: "an unresolved project",
          harnessProject: "Alpha",
          // No pool owns it yet: once one does, the card is asked again.
          otherPoolIds: [],
          harnessPoolId: "alpha",
        }),
      }),
    );
    expect(result).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      code: "harness_pool_account_in_other_project",
    });
    expect(result).not.toHaveProperty("otherProject");
  });
});

describe("the harness_pools tool's settings", () => {
  const runAs = (runId: string, params: Record<string, unknown>) =>
    createHarnessPoolsTool({ agentId: "main", sessionKey: "agent:main:main", runId }).execute("call-1", params);

  it("refuses to change reporting on a turn the operator's own words did not start, changing nothing", async () => {
    const result = (await runAs("run-not-operator", {
      action: "set",
      harness: "claude",
      setting: "reporting",
      value: "off",
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "error", error: "operator_only" });
    expect(mocks.request).not.toHaveBeenCalledWith("harnesses.settings.set", expect.anything());
  });

  it("sets it on the operator's own message in the turn, through the page's own method", async () => {
    const release = holdRunOperatorText("run-operator", "Turn Claude Code's reporting off.");
    try {
      const result = (await runAs("run-operator", {
        action: "set",
        harness: "claude",
        setting: "reporting",
        value: "off",
      })) as Record<string, unknown>;
      expect(result).toMatchObject({ status: "ok", setting: "reporting", value: "off" });
      expect(mocks.request).toHaveBeenCalledWith("harnesses.settings.set", {
        harness: "claude",
        setting: "reporting",
        value: "off",
      });
    } finally {
      release();
    }
  });

  it("refuses a setting or value it does not know", async () => {
    const release = holdRunOperatorText("run-operator-2", "Turn it off.");
    try {
      const result = (await runAs("run-operator-2", {
        action: "set",
        harness: "claude",
        setting: "telemetry",
        value: "off",
      })) as Record<string, unknown>;
      expect(result).toMatchObject({ status: "error", error: "invalid_params" });
    } finally {
      release();
    }
  });

  it("surfaces routerAccount state in list and names the router upstream service on unserved add", async () => {
    mocks.request.mockImplementation(async (method: string) =>
      method === "harnesses.pool.get"
        ? {
            harness: "claude",
            pools: [{ provider: "anthropic" }],
            list: [
              {
                profileId: "cliproxy:a3",
                provider: "cliproxy",
                label: "Paused Claude",
                phrase: "in_your_plan",
                canBill: false,
                family: true,
                served: false,
                state: "ready",
                routerAccount: { prefix: "a3", type: "claude", routerLabel: "CLIProxyAPI", disabledInRouter: true },
              },
              {
                profileId: "cliproxy:a5",
                provider: "cliproxy",
                label: "Offline Router",
                phrase: "in_your_plan",
                canBill: false,
                family: true,
                served: true,
                state: "ready",
                routerAccount: { prefix: "a5", type: "claude", routerLabel: "CLIProxyAPI", routerDown: true },
              },
            ],
            addable: [
              {
                profileId: "cliproxy:a6",
                provider: "cliproxy",
                label: "SENT",
                phrase: "in_your_plan",
                canBill: false,
                served: false,
                routerAccount: { prefix: "a6", type: "codex", plan: "plus", routerLabel: "CLIProxyAPI" },
              },
            ],
          }
        : { changed: true, list: [] },
    );

    const listed = (await run({ action: "list", harness: "claude" })) as unknown as {
      list: Array<Record<string, unknown>>;
    };
    expect(listed.list[0]).toMatchObject({
      profileId: "cliproxy:a3",
      state: "disabled-in-router",
      router: { service: "claude", via: "CLIProxyAPI", disabledInRouter: true },
    });
    expect(listed.list[1]).toMatchObject({
      profileId: "cliproxy:a5",
      state: "router-down",
      router: { service: "claude", via: "CLIProxyAPI", routerDown: true },
    });

    const added = (await run({ action: "add", harness: "claude", profileId: "cliproxy:a6" })) as { note?: string };
    expect(added.note).toContain("matching codex model");
    expect(added.note).not.toContain("cliproxy's models");
  });

  it("re-reads harnesses.pool.get after add, remove, and order so returned rows carry real served and state", async () => {
    const rawEditList = [
      { profileId: "anthropic:work", provider: "anthropic", phrase: "in_your_plan", canBill: false, family: true },
      { profileId: "openai:key", provider: "openai", phrase: "pay_per_use", canBill: true, family: false },
    ];
    const refreshedView = {
      harness: "claude",
      pools: [{ provider: "anthropic" }],
      list: [
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work",
          phrase: "in_your_plan",
          canBill: false,
          family: true,
          served: true,
          state: "ready",
        },
        {
          profileId: "openai:key",
          provider: "openai",
          label: "OpenAI",
          phrase: "pay_per_use",
          canBill: true,
          family: false,
          served: false,
          state: "ready",
        },
      ],
      addable: [
        {
          profileId: "anthropic:home",
          provider: "anthropic",
          label: "Home",
          phrase: "in_your_plan",
          canBill: false,
          served: true,
        },
      ],
    };
    mocks.request.mockImplementation(async (method: string) =>
      method === "harnesses.pool.get" ? refreshedView : { changed: true, list: rawEditList },
    );

    const removed = (await run({ action: "remove", harness: "claude", profileId: "cliproxy:a1" })) as unknown as {
      list: Array<Record<string, unknown>>;
    };
    expect(removed.list[0]).toMatchObject({ profileId: "anthropic:work", state: "ready" });
    expect(removed.list[0]).not.toHaveProperty("served");
    expect(removed.list[1]).toMatchObject({ profileId: "openai:key", served: false, state: "ready" });

    const ordered = (await run({
      action: "order",
      harness: "claude",
      order: ["anthropic:work", "openai:key"],
    })) as unknown as { list: Array<Record<string, unknown>> };
    expect(ordered.list[0]).not.toHaveProperty("served");
    expect(ordered.list[1]).toMatchObject({ profileId: "openai:key", served: false });

    const added = (await run({ action: "add", harness: "claude", profileId: "anthropic:home" })) as unknown as {
      list: Array<Record<string, unknown>>;
    };
    expect(added.list[0]).toMatchObject({ profileId: "anthropic:work", state: "ready" });
    expect(added.list[0]).not.toHaveProperty("served");

    // If the follow-up harnesses.pool.get fails after an edit already succeeded, fall back to the edit's list without erroring.
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") {
        throw new Error("transient refresh error");
      }
      return { changed: true, list: rawEditList };
    });
    const removedFallback = (await run({
      action: "remove",
      harness: "claude",
      profileId: "cliproxy:a1",
    })) as unknown as { status: string; changed: boolean; list: Array<Record<string, unknown>> };
    expect(removedFallback.status).toBe("ok");
    expect(removedFallback.changed).toBe(true);
    expect(removedFallback.list[0]).toMatchObject({ profileId: "anthropic:work" });
    expect(removedFallback.list[0]).not.toHaveProperty("served");
  });

  it("raises a harness-binding operator confirmation card for Mode 1 binding changes without calling harnesses.settings.set directly", async () => {
    mocks.request.mockImplementation(async (method: string) =>
      method === "pools.list" ? { pools: [{ id: "studio", name: "Studio Pool" }] } : { ok: true },
    );

    const mode1 = (await run({
      action: "set",
      harness: "claude",
      poolId: "studio",
      routingProfile: "coding",
      reason: "Route Claude Code through Studio Pool.",
    })) as Record<string, unknown>;
    expect(mode1).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      poolId: "studio",
      routingProfile: "coding",
    });
    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        change: {
          kind: "harness-binding",
          harness: "claude",
          harnessLabel: "Claude Code",
          poolId: "studio",
          poolName: "Studio Pool",
          routingProfile: "coding",
        },
      }),
    );
    expect(mocks.request).not.toHaveBeenCalledWith("harnesses.settings.set", expect.anything());

    // Nonexistent pool is rejected before raising a card.
    expect(await run({ action: "set", harness: "claude", poolId: "missing-pool" })).toMatchObject({
      status: "error",
      error: "not_found",
    });
  });

  it("refuses defaultMachineId with a plain reason and omits it from the tool schema", async () => {
    const tool = createHarnessPoolsTool({ agentId: "main", sessionKey: "agent:main:main" });
    const properties = (tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    expect(properties).not.toHaveProperty("defaultMachineId");

    for (const params of [
      { action: "set", harness: "antigravity", defaultMachineId: "mac-studio" },
      { action: "set", harness: "antigravity", defaultMachineId: null },
      { action: "set", harness: "antigravity", defaultMachineId: "mac-studio", quotaHoldPercent: 5 },
      { action: "set", harness: "claude", defaultMachineId: "mac-studio" },
    ]) {
      const answer = (await run(params)) as Record<string, unknown>;
      expect(answer).toMatchObject({ status: "error", error: "invalid_params" });
      expect(String(answer.message)).toMatch(/no default computer/i);
      expect(String(answer.message)).toMatch(/on the agent/i);
    }
    expect(mocks.askForAccess).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("asks on a harness-binding card to change a machine harness's quota hold, and writes nothing itself", async () => {
    mocks.request.mockImplementation(async () => ({ ok: true }));

    const off = (await run({
      action: "set",
      harness: "antigravity",
      quotaHoldPercent: 0,
      reason: "Let the coders use the whole Gemini week.",
    })) as Record<string, unknown>;
    expect(off).toMatchObject({ status: "ok", asked: true, pending: true, quotaHoldPercent: 0 });
    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        requesterId: "main",
        reason: "Let the coders use the whole Gemini week.",
        change: {
          kind: "harness-binding",
          harness: "antigravity",
          harnessLabel: "Antigravity CLI",
          quotaHoldPercent: 0,
        },
      }),
    );

    const reset = (await run({ action: "set", harness: "antigravity", quotaHoldPercent: null })) as Record<
      string,
      unknown
    >;
    expect(reset).toMatchObject({ status: "ok", asked: true, quotaHoldPercent: null });
    expect(mocks.askForAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({
        change: expect.objectContaining({ harness: "antigravity", quotaHoldPercent: null }),
      }),
    );

    // The card is the only way: no gateway method was called, so nothing was written.
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("refuses a quota hold outside 0 to 50, not an integer, or on an endpoint-routed harness, raising no card", async () => {
    for (const bad of [-1, 51, 12.5, "10", true, ""]) {
      const answer = (await run({ action: "set", harness: "antigravity", quotaHoldPercent: bad })) as Record<
        string,
        unknown
      >;
      expect(answer).toMatchObject({ status: "error", error: "invalid_params" });
      const message = answer.message;
      expect(typeof message === "string" ? message : "").toContain("quotaHoldPercent");
    }
    expect(await run({ action: "set", harness: "claude", quotaHoldPercent: 0 })).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
    expect(mocks.askForAccess).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("describes quotaHoldPercent in its schema as an integer 0 to 50 or null", () => {
    const tool = createHarnessPoolsTool({ agentId: "main" });
    expect(tool.parameters.properties.quotaHoldPercent).toMatchObject({
      type: ["integer", "null"],
      minimum: 0,
      maximum: 50,
    });
  });
});

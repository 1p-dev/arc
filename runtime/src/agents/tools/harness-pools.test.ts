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

  it("calls what a harness sends its maker telemetry and error reports, not usage", async () => {
    mocks.request.mockResolvedValue({
      ...VIEW,
      settings: {
        maker: "Anthropic",
        reporting: { on: false, source: "default", switches: "DISABLE_TELEMETRY=1" },
      },
    });
    const result = (await run({ action: "list", harness: "claude" })) as unknown as {
      settings: { reporting: { meaning: string } };
    };
    expect(result.settings.reporting.meaning).toBe(
      "Sends telemetry and error reports to Anthropic. Off, Arc sets DISABLE_TELEMETRY=1.",
    );
    const { description } = createHarnessPoolsTool({ agentId: "main" });
    expect(description).toContain("send telemetry and error reports to its maker");
    expect(description).not.toContain("usage and errors");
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
        { profileId: "anthropic:joined", joined: "by itself (its family's account)" },
      ],
    });
  });

  it.each([
    [
      "damaged",
      "Claude Code's saved settings are damaged",
      "The operator can reset these settings on Admin, Harnesses.",
    ],
    ["unavailable", "Arc can't read Claude Code's settings right now", "Try again in a moment."],
  ])("lists no accounts while the stored settings are %s, and says what ends it", async (state, why, fix) => {
    mocks.request.mockResolvedValue({ ...VIEW, storedSettings: { state } });
    const result = (await run({ action: "list", harness: "claude" })) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "error", error: "harness_settings_unreadable" });
    expect(result.message).toContain(why);
    expect(result.message).toContain(fix);
    expect(result).not.toHaveProperty("list");
  });

  it("answers an error for action=list and falls back to the edit list on refreshedList when poolUnreadable is true", async () => {
    mocks.request.mockResolvedValue({
      ...VIEW,
      storedSettings: { state: "ok" },
      poolUnreadable: true,
      list: [],
      addable: [],
    });
    const listed = (await run({ action: "list", harness: "claude" })) as Record<string, unknown>;
    expect(listed).toMatchObject({ status: "error", error: "harness_pool_unreadable" });
    expect(String(listed.message)).toContain("account pool");
    expect(listed).not.toHaveProperty("list");

    // When a post-edit refresh returns poolUnreadable with an empty list, refreshedList keeps the edit's fallback rows.
    let getCalls = 0;
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") {
        getCalls += 1;
        return getCalls === 1
          ? VIEW
          : { ...VIEW, storedSettings: { state: "ok" }, poolUnreadable: true, list: [], addable: [] };
      }
      return { changed: true, list: VIEW.list };
    });
    const added = (await run({ action: "add", harness: "claude", profileId: "anthropic:home" })) as Record<
      string,
      unknown
    >;
    expect(added).toMatchObject({
      status: "ok",
      changed: true,
      list: [expect.objectContaining({ profileId: "anthropic:work" })],
    });
  });

  it("says how to make the account of a computer's sign-in that Arc has none for, and nothing of it for another", async () => {
    const add = (harness: string) => run({ action: "add", harness, profileId: "google-antigravity:node-1" });
    expect(await add("antigravity")).toMatchObject({
      error: "not_found",
      message: expect.stringContaining('harness_setup (agent: "antigravity", agentId: '),
    });
    expect(await add("claude")).toMatchObject({
      error: "not_found",
      message: expect.not.stringContaining("harness_setup"),
    });
  });

  it("says what taking an account out of a harness's own list stops: a pool can still use it, an Antigravity chat never", async () => {
    const note = async (harness: string) =>
      ((await run({ action: "remove", harness, profileId: "acct:one" })) as unknown as { note: string }).note;
    expect(await note("claude")).toContain("can still use this account while it is in the pool");
    expect(await note("claude")).toContain("unless the account can bill and is off for Chat");
    expect(await note("antigravity")).toContain("whatever pool the chat has");
    expect(await note("antigravity")).not.toContain("still use");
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

  it("says an account it added isn't used while it waits for the operator", async () => {
    const added = { ...VIEW.list[0], profileId: "anthropic:home", label: "Home" };
    const answerWith = (state: string) =>
      mocks.request.mockImplementation(async (method: string) =>
        method === "harnesses.pool.get"
          ? { ...VIEW, list: [...VIEW.list, { ...added, state }] }
          : { changed: true, list: VIEW.list },
      );
    const note = async () =>
      ((await run({ action: "add", harness: "claude", profileId: "anthropic:home" })) as unknown as { note: string })
        .note;

    answerWith("needs-ok");
    expect(await note()).toContain(
      "Home is in Claude Code's accounts now, but Claude Code doesn't use it until the operator allows it in its window on the Accounts page.",
    );
    // The list can't be read again after the add: its own answer says it.
    let reads = 0;
    mocks.request.mockImplementation(async (method: string) => {
      if (method !== "harnesses.pool.get") {
        const { state: _none, ...entry } = added;
        return { changed: true, list: [...VIEW.list, { ...entry, needsOk: true }] };
      }
      reads += 1;
      if (reads > 1) {
        throw new Error("unavailable");
      }
      return { ...VIEW, list: [...VIEW.list, { ...added, state: "needs-ok" }] };
    });
    expect(await note()).toContain("doesn't use it until the operator allows it");
    answerWith("ready");
    expect(await note()).toContain("it cannot bill. It applies from Claude Code's next request.");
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

  it("refuses a sandboxed caller an add that needs the operator's card, raising none", async () => {
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      if (method === "harnesses.pool.add" && params?.profileId === "openai:default") {
        throw Object.assign(new Error("openai:default can bill, so it goes in only with the operator's yes."), {
          details: { code: "needs_yes", phrase: "pay_per_use", provider: "openai", label: "Jane Doe" },
        });
      }
      return { changed: true, list: VIEW.list };
    });
    const result = (await createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      sandboxed: true,
    }).execute("call-1", { action: "add", harness: "claude", profileId: "openai:default" })) as Record<string, unknown>;
    expect(JSON.stringify(result)).toMatch(/sandboxed/);
    expect(JSON.stringify(result)).not.toContain("Jane");
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("refuses a sandboxed caller an add of another project's account, raising no card and naming neither", async () => {
    mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      if (method === "harnesses.pool.add" && params?.profileId === "openai:default") {
        throw Object.assign(new Error("openai:default belongs to another project."), {
          details: {
            code: "harness_pool_account_in_other_project",
            phrase: "in_your_plan",
            provider: "openai",
            label: "Jane Doe",
          },
        });
      }
      return { changed: true, list: VIEW.list };
    });
    const resolveOtherProject = vi.fn(() => ({ accountProject: "Orion", harnessProject: "Alpha" }));
    const result = await createHarnessPoolsTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      sandboxed: true,
      resolveOtherProject,
    }).execute("call-1", { action: "add", harness: "claude", profileId: "openai:default" });
    const text = JSON.stringify(result);
    expect(text).toMatch(/sandboxed/);
    expect(text).not.toContain("Jane");
    expect(text).not.toContain("Orion");
    expect(mocks.askForAccess).not.toHaveBeenCalled();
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
    // Operator's card names the account's project and billing; agent payload stays neutral (no other project name).
    const cardDescription = describeHarnessPoolChangeAsked(raisedChange);
    expect(cardDescription).toContain("belongs to Orion");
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

  it.each([
    { by: "an order", params: { action: "order", order: ["anthropic:account-1"] } },
    { by: "an add that moves it", params: { action: "add", profileId: "anthropic:account-1", position: 0 } },
  ])("asks on the order's card when $by puts an account that can bill ahead, and writes nothing", async (row) => {
    const { params } = row;
    const accounts = [
      { profileId: "anthropic:account-1", label: "Work key", phrase: "pay_per_use" },
      { profileId: "anthropic:account-2", label: "Work", phrase: "in_your_plan" },
    ];
    const before = ["anthropic:account-2", "anthropic:account-1"];
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") {
        return VIEW;
      }
      throw Object.assign(new Error("only the operator does it"), {
        details: {
          code: "bills_first",
          ahead: ["anthropic:account-1"],
          provider: "anthropic",
          accounts,
          before,
        },
      });
    });

    const asked = await run({ harness: "claude", reason: "The plan is used up.", ...params });
    expect(asked).toMatchObject({ status: "ok", changed: false, asked: true, pending: true, requestId: "req-1" });
    // Nothing reads the harness's view on the way to an order's card: that read may bind it to a pool.
    if (params.action !== "add") {
      expect(mocks.request).not.toHaveBeenCalledWith("harnesses.pool.get", expect.anything());
    }
    expect(mocks.askForAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "The plan is used up.",
        change: {
          kind: "model-default",
          setting: "harness-order",
          provider: "anthropic",
          model: "anthropic",
          label: "Work key",
          harness: "claude",
          harnessLabel: "Claude Code",
          accounts,
          before,
        },
      }),
    );

    // Ids that name nobody reach the tool as sent; a sandboxed caller's others are refused before it (sandboxed-profile-ids.ts).
    mocks.askForAccess.mockClear();
    const sandboxed = createHarnessPoolsTool({ agentId: "main", sessionKey: "agent:main:main", sandboxed: true });
    expect(await sandboxed.execute("call-2", { harness: "claude", ...params })).toMatchObject({ error: "sandboxed" });
    expect(mocks.askForAccess).not.toHaveBeenCalled();
  });

  it("says that only the operator takes out an account the harness uses with their yes, and asks on no card", async () => {
    const message = "Claude Code uses this account only with the operator's yes. Nothing was changed.";
    mocks.request.mockRejectedValue(Object.assign(new Error(message), { details: { code: "keeps_yes" } }));

    const refused = await run({ action: "remove", harness: "claude", profileId: "anthropic:work" });
    expect(refused).toMatchObject({ status: "error", error: "operator_only", message });
    expect(mocks.askForAccess).not.toHaveBeenCalled();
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
    // No reason given: the card's line stays empty, with no account id or words meant for the agent.
    expect(mocks.askForAccess.mock.calls[0]?.[0]?.reason).toBe("");
    await tool.execute("call-2", {
      action: "add",
      harness: "claude",
      profileId: "openai:orion-key",
      reason: " You asked for it. ",
    });
    expect(mocks.askForAccess.mock.calls[1]?.[0]?.reason).toBe("You asked for it.");
    const raised = mocks.askForAccess.mock.calls[0]?.[0]?.change as HarnessPoolRequestChange;
    expect(raised).toMatchObject({
      provider: "openai",
      phrase: "pay_per_use",
      accountForm: "account",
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

  it("puts on both kinds of card what the account is, read in the gateway and not guessed from its ids", async () => {
    const via = { connectionProfileId: "cliproxy-2:default", adapter: "cliproxy", prefix: "a1", ref: "r1", label: "R" };
    const store = {
      version: 1,
      profiles: {
        // Two connections of one type: only the one with an account synced behind it has no switch of its own.
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-one" }, // secret-scan-ok: test fixture
        "cliproxy-2:default": { type: "api_key", provider: "cliproxy-2", key: "sk-two" }, // secret-scan-ok: test fixture
        "openai:via:cliproxy:a1": { type: "api_key", provider: "openai", key: "sk-via", via, servedModels: [] }, // secret-scan-ok: test fixture
        "google-antigravity:pc": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "pc",
          status: "signed-in",
          statusAt: 1,
        },
      },
    } as unknown as AuthProfileStore;
    for (const code of ["needs_yes", "harness_pool_account_in_other_project"]) {
      for (const [profileId, accountForm] of [
        ["cliproxy:default", "account"],
        ["cliproxy-2:default", "router-connection"],
        ["google-antigravity:pc", "computer-sign-in"],
      ]) {
        mocks.askForAccess.mockClear();
        mocks.request.mockImplementation(async (method: string) => {
          if (method === "harnesses.pool.get") {
            return VIEW;
          }
          throw Object.assign(new Error("refused"), { details: { code, phrase: "pay_per_use" } });
        });
        await createHarnessPoolsTool({
          agentId: "main",
          sessionKey: "agent:main:main",
          resolveOtherProject: () => undefined,
          describeAccount: (id) => describeHarnessPoolAccount(store, id),
        }).execute("call-1", { action: "add", harness: "claude", profileId });
        expect(mocks.askForAccess.mock.calls[0]?.[0]?.change).toMatchObject({ profileId, accountForm });
      }
    }
  });

  it("says that when another project's account is used depends on what pays, rather than that it applies", async () => {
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
    expect(result.note).toMatch(/depends on what pays for that chat/);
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
        requestedRunId: "run-operator",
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

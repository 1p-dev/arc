import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { ADMIN_SCOPE, READ_SCOPE } from "../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";
import { usageHandlers } from "./usage.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummaryCached: vi.fn(),
  reconcileProviderUsageCooldowns: vi.fn(),
  antigravityUsageEntries: vi.fn(),
}));

vi.mock("../../agents/harnesses/sign-in.js", () => ({
  harnessSignIns: () => [["antigravity", { usageEntries: mocks.antigravityUsageEntries }]],
}));

vi.mock("../../infra/provider-usage.js", () => ({
  loadProviderUsageSummaryCached: mocks.loadProviderUsageSummaryCached,
}));

vi.mock("../../agents/cooldown/reconcile.js", () => ({
  reconcileProviderUsageCooldowns: mocks.reconcileProviderUsageCooldowns,
}));

const SUMMARY: UsageSummary = {
  updatedAt: 1_700_000_000_000,
  providers: [
    {
      provider: "openai-codex",
      displayName: "ChatGPT",
      profileId: "openai-codex:default",
      windows: [{ label: "Week", usedPercent: 10, resetAt: 1_700_100_000_000 }],
    },
  ],
};

async function invokeUsageStatus(params: Record<string, unknown> = {}, client?: GatewayClient) {
  const respond = vi.fn();
  const warn = vi.fn();
  await usageHandlers["usage.status"]({
    params,
    respond,
    client,
    context: { logGateway: { warn } },
  } as unknown as Parameters<(typeof usageHandlers)["usage.status"]>[0]);
  return { respond, warn };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadProviderUsageSummaryCached.mockResolvedValue(SUMMARY);
  mocks.reconcileProviderUsageCooldowns.mockResolvedValue([]);
  mocks.antigravityUsageEntries.mockReturnValue([]);
});

describe("usage.status first-boot behavior", () => {
  it("returns live usage on the very first call without a globalThis warm-up skip", async () => {
    expect("__usageStatusWarmedUp" in globalThis).toBe(false);

    const { respond, warn } = await invokeUsageStatus();

    expect(mocks.loadProviderUsageSummaryCached).toHaveBeenCalledWith({ force: false });
    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).not.toHaveBeenCalled();
    expect("__usageStatusWarmedUp" in globalThis).toBe(false);
  });
});

describe("usage.status cooldown reconciliation", () => {
  it("reconciles live usage before returning the summary", async () => {
    const { respond, warn } = await invokeUsageStatus({ force: true });

    expect(mocks.loadProviderUsageSummaryCached).toHaveBeenCalledWith({ force: true });
    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(SUMMARY);
    expect(mocks.reconcileProviderUsageCooldowns.mock.invocationCallOrder[0]).toBeLessThan(
      respond.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it("still returns usage when cooldown persistence fails", async () => {
    mocks.reconcileProviderUsageCooldowns.mockRejectedValue(new Error("write failed"));

    const { respond, warn } = await invokeUsageStatus();

    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("provider cooldown reconciliation failed"));
  });
});

describe("usage.status and Antigravity CLI sign-ins", () => {
  const SIGN_IN = {
    provider: "antigravity",
    displayName: "Google · pc",
    windows: [{ label: "Gemini Models · Week", usedPercent: 55, resetAt: 1_700_200_000_000, accountWide: false }],
    lastSuccessAt: 1_699_999_000_000,
    signIn: { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc"] },
  };

  it("adds each sign-in's entry after the accounts, leaves every other entry as it was, and hides it from the reconciler", async () => {
    mocks.antigravityUsageEntries.mockReturnValue([SIGN_IN]);

    const { respond } = await invokeUsageStatus();

    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(SUMMARY);
    expect(respond).toHaveBeenCalledWith(true, { ...SUMMARY, providers: [...SUMMARY.providers, SIGN_IN] }, undefined);
  });

  it("still answers the accounts when the sign-ins cannot be read", async () => {
    mocks.antigravityUsageEntries.mockImplementation(() => {
      throw new Error("db closed");
    });

    const { respond, warn } = await invokeUsageStatus();

    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("antigravity usage entries unavailable"));
  });
});

// T-49ef6bd6b11d: the accounts behind a router carry the router's labels, which for a sign-in is the email. usage.status
// is READ-scoped, so only the operator's own client keeps them; everyone else gets "<plan> account <n>".
const ONE = "one@example.test"; // pii-ok: fake address
const TWO = "two@example.test"; // pii-ok: fake address
const THREE = "three@example.test"; // pii-ok: fake address

describe("usage.status: the accounts behind a router", () => {
  const ROUTER: UsageSummary = {
    updatedAt: 1_700_000_000_000,
    providers: [
      {
        provider: "cliproxy",
        displayName: "CLIProxyAPI",
        usageKind: "router-accounts",
        windows: [],
        routerAccounts: [
          {
            ref: "8640a1b2c3d4e5f6",
            label: ONE,
            type: "claude",
            plan: "Claude Code",
            status: "active",
            windows: [],
          }, // pii-ok: fake address
          {
            ref: "5820a1b2c3d4e5f6",
            label: TWO,
            type: "claude",
            plan: "Claude Code",
            status: "cooling",
            windows: [],
          }, // pii-ok: fake address
          {
            ref: "2910a1b2c3d4e5f6",
            label: THREE,
            type: "codex",
            plan: "Codex",
            tier: "plus",
            status: "active",
            windows: [],
          }, // pii-ok: fake address
        ],
      },
      ...SUMMARY.providers,
    ],
  };

  function client(kind: "operator" | "read-only" | "agent"): GatewayClient {
    if (kind === "agent") {
      // An agent over the loopback gateway, trusted or sandboxed alike: the gateway can't tell them apart.
      return {
        connect: { client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME } },
      } as unknown as GatewayClient;
    }
    return {
      connect: {
        role: "operator",
        scopes: kind === "operator" ? [ADMIN_SCOPE] : [READ_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
      },
    } as unknown as GatewayClient;
  }

  async function accountsFor(who: GatewayClient | undefined) {
    mocks.loadProviderUsageSummaryCached.mockResolvedValue(ROUTER);
    const { respond } = await invokeUsageStatus({}, who);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    return { payload, accounts: payload.providers.find((p) => p.provider === "cliproxy")?.routerAccounts ?? [] };
  }

  it("gives the operator's own client the router's labels", async () => {
    const { accounts } = await accountsFor(client("operator"));
    expect(accounts.map((a) => a.label)).toEqual([ONE, TWO, THREE]); // pii-ok: fake addresses
  });

  it.each([
    ["a read-only client", client("read-only")],
    ["an agent over the loopback gateway (trusted or sandboxed)", client("agent")],
    ["a caller with no client", undefined],
  ])("names each account by plan and number for %s, and changes nothing else", async (_label, who) => {
    const { payload, accounts } = await accountsFor(who);
    expect(accounts.map((a) => a.label)).toEqual(["Claude Code account 1", "Claude Code account 2", "Codex account 1"]);
    expect(JSON.stringify(payload)).not.toContain("@example.test");
    // Everything else the tile shows stays.
    expect(accounts.map((a) => [a.ref, a.plan, a.status])).toEqual([
      ["8640a1b2c3d4e5f6", "Claude Code", "active"],
      ["5820a1b2c3d4e5f6", "Claude Code", "cooling"],
      ["2910a1b2c3d4e5f6", "Codex", "active"],
    ]);
    expect(payload.providers.find((p) => p.provider === "openai-codex")).toEqual(SUMMARY.providers[0]);
    // The reconciler still saw the snapshot as the router gave it.
    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(ROUTER);
  });
});

// A harness's own sign-in carries the email the person told: like a router account's label, only the operator's own
// client keeps it (T-49ef6bd6b11d follow-up).
describe("usage.status: a sign-in's told email", () => {
  const TOLD = "told@example.test"; // pii-ok: fake address
  const ENTRY = {
    provider: "antigravity",
    profileId: "google-antigravity:node-pc",
    displayName: "Google · pc",
    windows: [],
    signIn: {
      harness: "antigravity",
      nodeId: "node-pc",
      computerName: "pc",
      agentIds: ["agy-pc"],
      email: TOLD,
      emailTold: true as const,
    },
  };
  function who(kind: "operator" | "read-only" | "agent"): GatewayClient {
    if (kind === "agent") {
      return {
        connect: { client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME } },
      } as unknown as GatewayClient;
    }
    return {
      connect: {
        role: "operator",
        scopes: kind === "operator" ? [ADMIN_SCOPE] : [READ_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
      },
    } as unknown as GatewayClient;
  }
  async function signInFor(client: GatewayClient | undefined) {
    mocks.antigravityUsageEntries.mockReturnValue([ENTRY]);
    const { respond } = await invokeUsageStatus({}, client);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    return { payload, entry: payload.providers.find((p) => p.provider === "antigravity") as typeof ENTRY | undefined };
  }

  it("keeps it for the operator's own client", async () => {
    const { entry } = await signInFor(who("operator"));
    expect(entry?.signIn).toMatchObject({ email: TOLD, emailTold: true });
  });

  it.each([
    ["a read-only client", who("read-only")],
    ["an agent over the loopback gateway (trusted or sandboxed)", who("agent")],
    ["a caller with no client", undefined],
  ])("drops it for %s, keeping the rest of the entry", async (_label, client) => {
    const { payload, entry } = await signInFor(client);
    expect(entry?.signIn).toEqual({
      harness: "antigravity",
      nodeId: "node-pc",
      computerName: "pc",
      agentIds: ["agy-pc"],
    });
    expect(entry?.profileId).toBe("google-antigravity:node-pc");
    expect(JSON.stringify(payload)).not.toContain("@example.test");
  });
});

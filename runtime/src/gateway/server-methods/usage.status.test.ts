import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { ADMIN_SCOPE, READ_SCOPE } from "../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { DEFAULT_PROJECT_ID } from "../../projects/store.js";
import type { GatewayClient } from "./types.js";
import { usageHandlers } from "./usage.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummaryCached: vi.fn(),
  reconcileProviderUsageCooldowns: vi.fn(),
  antigravityUsageEntries: vi.fn(),
  listProjectIdsForEntities: vi.fn(),
}));

vi.mock("../../agents/harnesses/sign-in.js", () => ({
  harnessSignIns: () => [["antigravity", { usageEntries: mocks.antigravityUsageEntries }]],
}));

vi.mock("../../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../projects/store.js")>();
  return {
    ...actual,
    listProjectIdsForEntities: mocks.listProjectIdsForEntities,
  };
});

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
  mocks.listProjectIdsForEntities.mockReturnValue(new Map());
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
    mocks.listProjectIdsForEntities.mockReturnValue(new Map([["agy-pc", ["project-1p"]]]));

    const { respond } = await invokeUsageStatus();

    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(SUMMARY);
    expect(mocks.listProjectIdsForEntities).toHaveBeenCalledTimes(1);
    expect(mocks.listProjectIdsForEntities).toHaveBeenCalledWith("agent", ["agy-pc"]);
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        ...SUMMARY,
        providers: [
          ...SUMMARY.providers,
          { ...SIGN_IN, signIn: { ...SIGN_IN.signIn, projectIds: ["project-1p"] } },
        ],
      },
      undefined,
    );
  });

  it("derives signIn.projectIds across multiple machines in one bounded query and preserves quotaStatus/quotaReason", async () => {
    const pc = {
      ...SIGN_IN,
      signIn: { ...SIGN_IN.signIn, quotaStatus: "ok" as const },
    };
    const win = {
      provider: "antigravity",
      displayName: "Google · win",
      windows: [],
      signIn: {
        harness: "antigravity",
        nodeId: "node-win",
        computerName: "win",
        agentIds: ["agy-local"],
        quotaStatus: "not_reported" as const,
        quotaReason: "unsupported_version",
      },
    };
    mocks.antigravityUsageEntries.mockReturnValue([pc, win]);
    mocks.listProjectIdsForEntities.mockReturnValue(
      new Map([
        ["agy-pc", ["project-1p"]],
        ["agy-local", ["project-local"]],
      ]),
    );

    const { respond } = await invokeUsageStatus();
    expect(mocks.listProjectIdsForEntities).toHaveBeenCalledTimes(1);
    expect(mocks.listProjectIdsForEntities).toHaveBeenCalledWith("agent", ["agy-pc", "agy-local"]);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const entries = payload.providers.filter((p) => p.provider === "antigravity") as Array<{
      signIn?: { nodeId: string; projectIds?: string[]; quotaStatus?: string; quotaReason?: string };
    }>;
    expect(entries).toHaveLength(2);
    expect(entries[0]?.signIn).toMatchObject({ nodeId: "node-pc", projectIds: ["project-1p"], quotaStatus: "ok" });
    expect(entries[1]?.signIn).toMatchObject({
      nodeId: "node-win",
      projectIds: ["project-local"],
      quotaStatus: "not_reported",
      quotaReason: "unsupported_version",
    });
  });

  it("defaults unlinked agents to DEFAULT_PROJECT_ID and stays resilient when project_links lookup fails", async () => {
    mocks.antigravityUsageEntries.mockReturnValue([SIGN_IN]);
    mocks.listProjectIdsForEntities.mockReturnValue(new Map());

    const { respond: unlinkedRespond } = await invokeUsageStatus();
    expect(unlinkedRespond).toHaveBeenCalledWith(
      true,
      {
        ...SUMMARY,
        providers: [
          ...SUMMARY.providers,
          { ...SIGN_IN, signIn: { ...SIGN_IN.signIn, projectIds: [DEFAULT_PROJECT_ID] } },
        ],
      },
      undefined,
    );

    mocks.listProjectIdsForEntities.mockImplementation(() => {
      throw new Error("db unavailable");
    });

    const { respond, warn } = await invokeUsageStatus();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("own sign-in project links unavailable"));
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        ...SUMMARY,
        providers: [
          ...SUMMARY.providers,
          { ...SIGN_IN, signIn: { ...SIGN_IN.signIn, projectIds: [DEFAULT_PROJECT_ID] } },
        ],
      },
      undefined,
    );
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

describe("usage.status: virtual accounts behind a router are ordinary per-profile snapshots", () => {
  const VIRTUAL_SUMMARY: UsageSummary = {
    updatedAt: 1_700_000_000_000,
    providers: [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:via:cliproxy:a1",
        accountLabel: "a1",
        viaLabel: "CLIProxyAPI",
        plan: "max",
        status: "active",
        windows: [{ label: "5h", usedPercent: 18, resetAt: 1_700_010_000_000 }],
      },
      ...SUMMARY.providers,
    ],
  };

  it("returns standard per-profile snapshots with separate viaLabel and no routerAccounts or usageKind", async () => {
    mocks.loadProviderUsageSummaryCached.mockResolvedValue(VIRTUAL_SUMMARY);
    const { respond } = await invokeUsageStatus({});
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const virtual = payload.providers.find((p) => p.profileId === "anthropic:via:cliproxy:a1");
    expect(virtual).toMatchObject({
      provider: "anthropic",
      profileId: "anthropic:via:cliproxy:a1",
      accountLabel: "a1",
      viaLabel: "CLIProxyAPI",
      status: "active",
    });
    expect(virtual?.usageKind).toBeUndefined();
    expect("routerAccounts" in (virtual ?? {})).toBe(false);
    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(VIRTUAL_SUMMARY);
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
      projectIds: [DEFAULT_PROJECT_ID],
    });
    expect(entry?.profileId).toBe("google-antigravity:node-pc");
    expect(JSON.stringify(payload)).not.toContain("@example.test");
  });
});

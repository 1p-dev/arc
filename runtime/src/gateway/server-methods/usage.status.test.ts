import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { DEFAULT_PROJECT_ID } from "../../projects/store.js";
import { ADMIN_SCOPE, READ_SCOPE } from "../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";
import { usageHandlers } from "./usage.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummaryCached: vi.fn(),
  reconcileProviderUsageCooldowns: vi.fn(),
  antigravityUsageEntries: vi.fn(),
  listProjectIdsForEntities: vi.fn(),
  loadAuthProfileStoreForRuntime: vi.fn(),
  readOpenLimitResetAttempts: vi.fn(() => new Map()),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/store.js")>();
  return {
    ...actual,
    loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
  };
});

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

vi.mock("../limit-resets/attempts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../limit-resets/attempts.js")>()),
  readOpenLimitResetAttempts: mocks.readOpenLimitResetAttempts,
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

const EXPECTED_SUMMARY: UsageSummary = {
  ...SUMMARY,
  providers: SUMMARY.providers.map((entry) => ({
    ...entry,
    accountLabel: "ChatGPT",
    status: "active",
  })),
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

const EMPTY_AUTH_STORE: AuthProfileStore = { version: 1, profiles: {} };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadProviderUsageSummaryCached.mockResolvedValue(SUMMARY);
  mocks.reconcileProviderUsageCooldowns.mockResolvedValue([]);
  mocks.antigravityUsageEntries.mockReturnValue([]);
  mocks.listProjectIdsForEntities.mockReturnValue(new Map());
  mocks.loadAuthProfileStoreForRuntime.mockReturnValue(EMPTY_AUTH_STORE);
});

describe("usage.status first-boot behavior", () => {
  it("returns live usage on the very first call without a globalThis warm-up skip", async () => {
    expect("__usageStatusWarmedUp" in globalThis).toBe(false);

    const { respond, warn } = await invokeUsageStatus();

    expect(mocks.loadProviderUsageSummaryCached).toHaveBeenCalledWith({ force: false });
    expect(respond).toHaveBeenCalledWith(true, EXPECTED_SUMMARY, undefined);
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
    expect(respond).toHaveBeenCalledWith(true, EXPECTED_SUMMARY, undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it("still returns usage when cooldown persistence fails", async () => {
    mocks.reconcileProviderUsageCooldowns.mockRejectedValue(new Error("write failed"));

    const { respond, warn } = await invokeUsageStatus();

    expect(respond).toHaveBeenCalledWith(true, EXPECTED_SUMMARY, undefined);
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
        ...EXPECTED_SUMMARY,
        providers: [
          ...EXPECTED_SUMMARY.providers,
          {
            ...SIGN_IN,
            accountLabel: "pc",
            status: "active",
            signIn: { ...SIGN_IN.signIn, projectIds: ["project-1p"] },
          },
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
        ...EXPECTED_SUMMARY,
        providers: [
          ...EXPECTED_SUMMARY.providers,
          {
            ...SIGN_IN,
            accountLabel: "pc",
            status: "active",
            signIn: { ...SIGN_IN.signIn, projectIds: [DEFAULT_PROJECT_ID] },
          },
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
        ...EXPECTED_SUMMARY,
        providers: [
          ...EXPECTED_SUMMARY.providers,
          {
            ...SIGN_IN,
            accountLabel: "pc",
            status: "active",
            signIn: { ...SIGN_IN.signIn, projectIds: [DEFAULT_PROJECT_ID] },
          },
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

    expect(respond).toHaveBeenCalledWith(true, EXPECTED_SUMMARY, undefined);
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
      identityCheck: true as const,
      identityDrift: { expected: TOLD, seen: "other@example.test", since: 1 }, // pii-ok: fake address
      identityRecheckDue: true as const,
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
    expect(entry?.signIn).toMatchObject({
      email: TOLD,
      emailTold: true,
      identityCheck: true,
      identityDrift: { expected: TOLD, seen: "other@example.test", since: 1 }, // pii-ok: fake address
      identityRecheckDue: true,
    });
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
      // The identity marks stay; the drift, which names two emails, goes like the email.
      identityCheck: true,
      identityRecheckDue: true,
    });
    expect(entry?.profileId).toBe("google-antigravity:node-pc");
    expect(JSON.stringify(payload)).not.toContain("@example.test");
  });
});

describe("usage.status: unified accountLabel and status across providers", () => {
  const OPERATOR_CLIENT = {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;

  const AGENT_CLIENT = {
    connect: {
      client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME },
    },
  } as unknown as GatewayClient;

  it("fills accountLabel and active/blocked status for Kimi, suffixed Antigravity, and leaves Claude unchanged", async () => {
    const kimiWindows = [
      { label: "5h", usedPercent: 18, resetAt: 1_900_000_000_000 },
      { label: "Month", usedPercent: 42, resetAt: 1_900_500_000_000 },
    ];
    const agyWindows = [
      { label: "Gemini Models · Week", usedPercent: 30, resetAt: 1_900_100_000_000, accountWide: false as const },
      {
        label: "Claude and GPT models · Week",
        usedPercent: 100,
        resetAt: 1_900_200_000_000,
        accountWide: false as const,
        blocked: true,
      },
    ];
    const claudeActiveWindows = [{ label: "5h", usedPercent: 25, resetAt: 1_900_000_000_000 }];
    const claudeBlockedWindows = [{ label: "5h", usedPercent: 100, resetAt: 1_900_000_000_000, blocked: true }];

    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: 1_700_000_000_000,
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:default",
          windows: kimiWindows,
        },
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:via:cliproxy:a1",
          accountLabel: "a1",
          viaLabel: "CLIProxyAPI",
          status: "active",
          windows: claudeActiveWindows,
        },
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:via:cliproxy:a2",
          accountLabel: "Claude Team",
          viaLabel: "CLIProxyAPI",
          status: "blocked",
          windows: claudeBlockedWindows,
        },
      ],
    });
    mocks.antigravityUsageEntries.mockReturnValue([
      {
        provider: "antigravity",
        profileId: "google-antigravity:5aee3d7f~agy-d2",
        displayName: "Google · pc (~/agy-d2)",
        windows: agyWindows,
        signIn: {
          harness: "antigravity",
          nodeId: "5aee3d7f",
          home: "agy-d2",
          computerName: "pc",
          customName: "Antigravity d2",
          agentIds: ["agy-pc-d2"],
          status: "signed-in",
          email: "d2@example.test", // pii-ok: fake fixture address
        },
      },
      {
        provider: "antigravity",
        profileId: "google-antigravity:5aee3d7f~local-d1",
        displayName: "Google · pc (~/local-d1)",
        windows: [
          { label: "Gemini Models · Week", usedPercent: 10, resetAt: 1_900_100_000_000, accountWide: false as const },
        ],
        signIn: {
          harness: "antigravity",
          nodeId: "5aee3d7f",
          home: "local-d1",
          computerName: "pc",
          agentIds: ["agy-local-d1"],
          status: "signed-in",
          email: "d1@example.test", // pii-ok: fake fixture address
        },
      },
    ]);

    const { respond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

    expect(byId.get("kimi:default")).toMatchObject({
      accountLabel: "Kimi Code",
      status: "active",
      windows: kimiWindows,
    });
    expect(byId.get("google-antigravity:5aee3d7f~agy-d2")).toMatchObject({
      accountLabel: "Antigravity d2",
      status: "active",
      windows: agyWindows,
    });
    expect(byId.get("google-antigravity:5aee3d7f~local-d1")).toMatchObject({
      accountLabel: "d1@example.test", // pii-ok: fake fixture address
      status: "active",
    });
    expect(byId.get("anthropic:via:cliproxy:a1")).toMatchObject({
      accountLabel: "a1",
      viaLabel: "CLIProxyAPI",
      status: "active",
      windows: claudeActiveWindows,
    });
    expect(byId.get("anthropic:via:cliproxy:a2")).toMatchObject({
      accountLabel: "Claude Team",
      viaLabel: "CLIProxyAPI",
      status: "blocked",
      windows: claudeBlockedWindows,
    });
  });

  it("uses the profile display name from the auth store for Kimi and marks blocked on 100% window or cooldown", async () => {
    const futureCooldown = Date.now() + 30 * 60_000;
    mocks.loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: {
        "kimi:default": {
          type: "api_key",
          provider: "kimi",
          key: "kimi-fixture-key-1", // secret-scan-ok: inert fixture
          metadata: { displayName: "Kimi Coding" },
        },
        "kimi:full": {
          type: "api_key",
          provider: "kimi",
          key: "kimi-fixture-key-2", // secret-scan-ok: inert fixture
        },
      },
      usageStats: {
        "kimi:default": {
          usageCooldownUntil: futureCooldown,
          usageCooldownReason: "5h-limit",
        },
      },
    });
    const cooledWindows = [{ label: "5h", usedPercent: 12, resetAt: futureCooldown }];
    const fullWindows = [
      { label: "5h", usedPercent: 100, resetAt: futureCooldown },
      { label: "Month", usedPercent: 40, resetAt: futureCooldown + 86_400_000 },
    ];
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: 1_700_000_000_000,
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:default",
          windows: cooledWindows,
        },
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:full",
          windows: fullWindows,
        },
      ],
    });

    const { respond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

    expect(byId.get("kimi:default")).toMatchObject({
      accountLabel: "Kimi Coding",
      status: "blocked",
      windows: cooledWindows,
    });
    expect(byId.get("kimi:full")).toMatchObject({
      accountLabel: "Kimi Code",
      status: "blocked",
      windows: fullWindows,
    });
  });

  it("marks suffixed Antigravity rows blocked on resting cooldown or all-groups 100%, and redacts email for non-operators", async () => {
    const futureRest = Date.now() + 20 * 60_000;
    const allFullWindows = [
      {
        label: "Gemini Models · Week",
        usedPercent: 100,
        resetAt: futureRest,
        accountWide: false as const,
        blocked: true,
      },
      {
        label: "Claude and GPT models · Week",
        usedPercent: 100,
        resetAt: futureRest,
        accountWide: false as const,
        blocked: true,
      },
    ];
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({ updatedAt: 1_700_000_000_000, providers: [] });
    mocks.antigravityUsageEntries.mockReturnValue([
      {
        provider: "antigravity",
        profileId: "google-antigravity:5aee3d7f~agy-d2",
        displayName: "Google · pc (~/agy-d2)",
        windows: [{ label: "Gemini Models · Week", usedPercent: 20, resetAt: futureRest, accountWide: false as const }],
        resting: { until: futureRest, reason: "limit" },
        signIn: {
          harness: "antigravity",
          nodeId: "5aee3d7f",
          home: "agy-d2",
          computerName: "pc",
          agentIds: ["agy-pc-d2"],
          status: "signed-in",
          email: "hidden@example.test", // pii-ok: fake fixture address
        },
      },
      {
        provider: "antigravity",
        profileId: "google-antigravity:5aee3d7f~local-d1",
        displayName: "Google · pc (~/local-d1)",
        windows: allFullWindows,
        signIn: {
          harness: "antigravity",
          nodeId: "5aee3d7f",
          home: "local-d1",
          computerName: "pc",
          agentIds: ["agy-local-d1"],
          status: "signed-in",
        },
      },
    ]);

    const { respond } = await invokeUsageStatus({}, AGENT_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

    expect(byId.get("google-antigravity:5aee3d7f~agy-d2")).toMatchObject({
      accountLabel: "pc (~/agy-d2)",
      status: "blocked",
    });
    expect(byId.get("google-antigravity:5aee3d7f~local-d1")).toMatchObject({
      accountLabel: "pc (~/local-d1)",
      status: "blocked",
      windows: allFullWindows,
    });
    expect(JSON.stringify(payload)).not.toContain("hidden@example.test"); // pii-ok: fake fixture address
  });

  it("keeps extraUsage.canServe active past 100% and maps expired/needs-verifying sign-ins cleanly", async () => {
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: 1_700_000_000_000,
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:direct",
          accountLabel: "direct@example.test", // pii-ok: fake fixture address
          windows: [{ label: "5h", usedPercent: 100, resetAt: 1_900_000_000_000 }],
          extraUsage: { enabled: true, canServe: true },
        },
      ],
    });
    mocks.antigravityUsageEntries.mockReturnValue([
      {
        provider: "antigravity",
        profileId: "google-antigravity:node-pc~expired",
        displayName: "Google · pc (~/expired)",
        windows: [],
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          home: "expired",
          computerName: "pc",
          agentIds: ["agy-expired"],
          status: "expired",
        },
      },
      {
        provider: "antigravity",
        profileId: "google-antigravity:node-pc~verify",
        displayName: "Google · pc (~/verify)",
        windows: [],
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          home: "verify",
          computerName: "pc",
          agentIds: ["agy-verify"],
          status: "needs-verifying",
        },
      },
    ]);

    const { respond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

    expect(byId.get("anthropic:direct")).toMatchObject({
      accountLabel: "direct@example.test", // pii-ok: fake fixture address
      status: "active",
    });
    expect(byId.get("google-antigravity:node-pc~expired")).toMatchObject({
      accountLabel: "pc (~/expired)",
      status: "needs-sign-in",
    });
    expect(byId.get("google-antigravity:node-pc~verify")).toMatchObject({
      accountLabel: "pc (~/verify)",
      status: "blocked",
    });
  });

  it("redacts direct API-key and OAuth emails from accountLabel for non-operator callers while keeping them for operators", async () => {
    const READ_ONLY_CLIENT = {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
      },
    } as unknown as GatewayClient;

    mocks.loadAuthProfileStoreForRuntime.mockReturnValue({
      version: 1,
      profiles: {
        "kimi:default": {
          type: "api_key",
          provider: "kimi",
          key: "kimi-fixture-key-3", // secret-scan-ok: inert fixture
          email: "kimi-profile@example.test", // pii-ok: fake fixture address
        },
        "kimi:named": {
          type: "api_key",
          provider: "kimi",
          key: "kimi-fixture-key-4", // secret-scan-ok: inert fixture
          metadata: { displayName: "Kimi Team" },
        },
        "anthropic:default": {
          type: "oauth",
          provider: "anthropic",
          access: "tok",
          refresh: "ref",
          expires: Date.now() + 60_000,
          email: "oauth-profile@example.test", // pii-ok: fake fixture address
        },
      },
    });
    const future = Date.now() + 60 * 60_000;
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: 1_700_000_000_000,
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:default",
          accountLabel: "kimi-stored@example.test", // pii-ok: fake fixture address
          windows: [{ label: "5h", usedPercent: 10, resetAt: future }],
        },
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:named",
          accountLabel: "kimi-named@example.test", // pii-ok: fake fixture address
          windows: [{ label: "5h", usedPercent: 10, resetAt: future }],
        },
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:default",
          accountLabel: "oauth-stored@example.test", // pii-ok: fake fixture address
          windows: [{ label: "5h", usedPercent: 10, resetAt: future }],
        },
      ],
    });

    for (const nonOperator of [AGENT_CLIENT, READ_ONLY_CLIENT, undefined]) {
      const { respond } = await invokeUsageStatus({}, nonOperator);
      const payload = respond.mock.calls[0]?.[1] as UsageSummary;
      const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

      expect(byId.get("kimi:default")?.accountLabel).toBe("Kimi Code");
      expect(byId.get("kimi:named")?.accountLabel).toBe("Kimi Team");
      expect(byId.get("anthropic:default")?.accountLabel).toBe("Claude");
      expect(JSON.stringify(payload)).not.toContain("@example.test"); // pii-ok: fake fixture address
    }

    const { respond: opRespond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const opPayload = opRespond.mock.calls[0]?.[1] as UsageSummary;
    const opById = new Map(opPayload.providers.map((row) => [row.profileId, row]));
    expect(opById.get("kimi:default")?.accountLabel).toBe("kimi-stored@example.test"); // pii-ok: fake fixture address
    expect(opById.get("anthropic:default")?.accountLabel).toBe("oauth-stored@example.test"); // pii-ok: fake fixture address
  });

  it("keeps stale readings, refreshIssue rows, expired windows, and supplemental limitsReached active", async () => {
    const now = Date.now();
    const past = now - 60_000;
    const future = now + 60 * 60_000;
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: now,
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:stale",
          stale: true,
          windows: [{ label: "5h", usedPercent: 100, resetAt: future }],
        },
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:refresh-issue",
          refreshIssue: { message: "Timeout", observedAt: now },
          windows: [{ label: "5h", usedPercent: 100, resetAt: future }],
        },
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:expired-reset",
          windows: [{ label: "5h", usedPercent: 100, resetAt: past }],
        },
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:expired-retry",
          windows: [{ label: "5h", usedPercent: 80, blocked: true, retryAt: past }],
        },
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: "openai-codex:code-review",
          windows: [
            { label: "5h", usedPercent: 20, resetAt: future },
            { label: "Code review · Week", usedPercent: 100, resetAt: future, accountWide: false },
          ],
          limitsReached: [{ label: "Code review", resetAt: future }],
        },
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: "openai-codex:expired-limit",
          windows: [{ label: "5h", usedPercent: 99, resetAt: past }],
          limitsReached: [{ label: "ChatGPT", resetAt: past }],
        },
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: "openai-codex:active-limit",
          windows: [{ label: "5h", usedPercent: 99, resetAt: future }],
          limitsReached: [{ label: "ChatGPT", resetAt: future }],
        },
      ],
    });

    const { respond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

    expect(byId.get("kimi:stale")?.status).toBe("active");
    expect(byId.get("kimi:refresh-issue")?.status).toBe("active");
    expect(byId.get("kimi:expired-reset")?.status).toBe("active");
    expect(byId.get("kimi:expired-retry")?.status).toBe("active");
    expect(byId.get("openai-codex:code-review")?.status).toBe("active");
    expect(byId.get("openai-codex:expired-limit")?.status).toBe("active");
    expect(byId.get("openai-codex:active-limit")?.status).toBe("blocked");
  });

  it("keeps a lone supplemental accountWide: false window at 100% active instead of blocked", async () => {
    const future = Date.now() + 60 * 60_000;
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: Date.now(),
      providers: [
        {
          provider: "anthropic",
          displayName: "Claude",
          profileId: "anthropic:supplemental-only",
          windows: [{ label: "Fable 5", usedPercent: 100, resetAt: future, accountWide: false }],
        },
      ],
    });
    mocks.antigravityUsageEntries.mockReturnValue([
      {
        provider: "antigravity",
        profileId: "google-antigravity:node-pc~single-group",
        displayName: "Google · pc (~/single-group)",
        windows: [
          { label: "Gemini Models · Week", usedPercent: 100, resetAt: future, accountWide: false, blocked: true },
        ],
        signIn: {
          harness: "antigravity",
          nodeId: "node-pc",
          home: "single-group",
          computerName: "pc",
          agentIds: ["agy-single"],
          status: "signed-in",
        },
      },
    ]);

    const { respond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const byId = new Map(payload.providers.map((row) => [row.profileId, row]));

    expect(byId.get("anthropic:supplemental-only")?.status).toBe("active");
    expect(byId.get("google-antigravity:node-pc~single-group")?.status).toBe("active");
  });

  it("leaves status unset on unread placeholders with no windows and no observation timestamps", async () => {
    mocks.loadProviderUsageSummaryCached.mockResolvedValue({
      updatedAt: Date.now(),
      providers: [
        {
          provider: "kimi",
          displayName: "Kimi Code",
          profileId: "kimi:unread",
          windows: [],
        },
      ],
    });

    const { respond } = await invokeUsageStatus({}, OPERATOR_CLIENT);
    const payload = respond.mock.calls[0]?.[1] as UsageSummary;
    const unread = payload.providers.find((row) => row.profileId === "kimi:unread");

    expect(unread?.accountLabel).toBe("Kimi Code");
    expect(unread?.status).toBeUndefined();
  });
});

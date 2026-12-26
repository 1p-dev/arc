/**
 * Non-blocking operator approval card after an agent saves a key or sign-in on
 * a switched-off provider or turned-off account (`provider-turn-on-card.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecApprovalTurnOn } from "../../infra/exec-approvals.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import type { TurnOnProviderRow } from "./provider-turn-on-card.js";

const recorded = vi.hoisted(() => ({ logs: [] as string[] }));

vi.mock("../../logging/subsystem.js", () => {
  const logger = {
    info: (line: string) => recorded.logs.push(line),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});
vi.mock("../../gateway/player-one-plans-own-account.js", () => ({
  afterChatUseMayHaveStarted: vi.fn(),
  isRoutableOwnChatAccountNow: vi.fn(() => false),
  ownChatAccountsOfProvider: vi.fn(() => []),
}));

const { clearTakeOnCardsForTest } = await import("./policy/take-on-card.js");
const {
  askOperatorToTurnOnAfterConnect,
  billingExpandedSinceCard,
  describeTurnOnBilling,
  turnOnAfterConnectCardLine,
  wouldTurnOnEndPlayerOneFreeTrial,
} = await import("./provider-turn-on-card.js");

// 2026-12-24T12:30:00.000Z (13:30 in Europe/Malta)
const NOW = Date.UTC(2026, 11, 24, 12, 30, 0);
const NOW_ISO = new Date(NOW).toISOString();
const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };

function rig(
  initialStore: AuthProfileStore,
  initialRows: TurnOnProviderRow[] = [
    { id: "openai", type: "openai", baseUrl: "https://api.openai.com/v1", enabled: false, discovery: false },
  ],
) {
  let store = initialStore;
  let rows = initialRows;
  const answers = new Map<string, (yes: boolean | null) => void>();
  const asks: Array<{ id: string; line: string; operatorOnly?: boolean }> = [];
  const facts: Array<ExecApprovalTurnOn | undefined> = [];
  const notes: Array<{ text: string; event: unknown }> = [];
  /** What the page is told of the answer: its outcome, then its reason. */
  const outcomes: unknown[][] = [];
  const enableProvider = vi.fn(() => true);
  const disableProvider = vi.fn(() => true);
  const enableAccount = vi.fn(async () => true);
  const afterEnabled = vi.fn();

  const deps = {
    readStore: () => store,
    providerRows: vi.fn((): TurnOnProviderRow[] => rows),
    readDiscoveredModels: () => [],
    readConfiguredModels: () => [],
    readAutomaticHarnesses: () => [],
    timeZone: "UTC",
    enableProvider,
    disableProvider,
    enableAccount,
    afterEnabled,
    now: () => NOW,
    card: {
      askOperator: (ask: { id: string; line: string; operatorOnly?: boolean; turnOn?: ExecApprovalTurnOn }) => {
        facts.push(ask.turnOn);
        asks.push({ id: ask.id, line: ask.line, ...(ask.operatorOnly ? { operatorOnly: true } : {}) });
        return new Promise<boolean | null>((resolve) => answers.set(ask.id, resolve));
      },
      deliverNote: async (params: { input: { text: string; data?: Record<string, unknown> } }) => {
        notes.push({ text: params.input.text, event: params.input.data?.event });
        outcomes.push([params.input.data?.turnOnOutcome, params.input.data?.turnOnReason]);
      },
      recordNote: async () => undefined,
      askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
      waiting: {
        keep: async () => undefined,
        markAnswered: async () => undefined,
        forget: async () => undefined,
      },
    },
  };

  const setStore = (next: AuthProfileStore) => {
    store = next;
  };
  const setRows = (next: TurnOnProviderRow[]) => {
    rows = next;
  };
  const answer = async (id: string, yes: boolean | null) => {
    answers.get(id)?.(yes);
    await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
  };

  return {
    deps,
    asks,
    facts,
    notes,
    outcomes,
    enableProvider,
    disableProvider,
    enableAccount,
    afterEnabled,
    setStore,
    setRows,
    answer,
  };
}

describe("describeTurnOnBilling and turnOnAfterConnectCardLine", () => {
  const billingOpts = {
    readDiscoveredModels: () => [],
    readConfiguredModels: () => [],
    readAutomaticHarnesses: () => [],
    timeZone: "UTC",
  };

  it("names existing automatic pay-per-use accounts alongside newly held accounts when turning a provider back on", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:work": {
          type: "api_key",
          provider: "openai",
          key: "k1", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "Work API" },
        },
        "openai:new": {
          type: "api_key",
          provider: "openai",
          key: "k2", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "New API" },
        },
      },
      accountPlace: { "openai:work": "routable", "openai:new": "not_routable" },
      accountKindPlaces: {
        "openai:work": { places: { "image-generation": "not_routable" } },
        "openai:new": {
          places: { "image-generation": "not_routable" },
          stepOpenAt: NOW,
        },
      },
    };
    const billing = describeTurnOnBilling(
      store,
      {
        providerId: "openai",
        profileId: "openai:new",
        providerStayedOff: true,
        accountStayedOff: false,
      },
      NOW,
      billingOpts,
    );
    expect(billing.line).toMatch(
      /^These can add to your bill:\nWork API: Arc uses it by itself for Chat.*\nNew API: only when you pick it$/u,
    );

    const line = turnOnAfterConnectCardLine({
      providerName: "OpenAI",
      accountName: "New API",
      providerStayedOff: true,
      accountStayedOff: false,
      savedKind: "key",
      billing,
    });
    expect(line).toMatch(
      /^Turn provider "OpenAI" back on\? The new key for New API was saved, and OpenAI stayed off\. Once on, it stays on until you turn it off\.\nThese can add to your bill:\n/,
    );
  });

  it("names a coding harness that uses a pick-only account automatically instead of saying nothing used automatically yet", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:work": {
          type: "api_key",
          provider: "openai",
          key: "k1", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "Work API" },
        },
      },
      accountPlace: { "openai:work": "not_routable" },
      accountKindPlaces: {
        "openai:work": { places: {}, stepOpenAt: NOW },
      },
    };
    const billing = describeTurnOnBilling(
      store,
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: false,
      },
      NOW,
      { ...billingOpts, readAutomaticHarnesses: () => ["Claude Code"] },
    );
    expect(billing.line).toContain("Work API: Arc uses it by itself for Claude Code");
    expect(billing.line).not.toContain("only when you pick it");
  });

  it("includes virtual accounts routed behind a switched-off router provider", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          key: "router-key", // secret-scan-ok: synthetic fixture
        },
        "openai:via:cliproxy:a1": {
          type: "api_key",
          provider: "openai",
          key: "router-key", // secret-scan-ok: synthetic fixture
          accountKind: "api",
          servedModels: ["gpt-5"],
          servedKinds: ["chat"],
          display: { status: "active" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "CLIProxyAPI",
          },
          metadata: { displayName: "Router OpenAI a1" },
        },
      },
      ownerBilling: {
        "cliproxy:default": { default: { mode: "flat_rate", by: "operator", at: NOW_ISO } },
      },
      accountPlace: { "openai:via:cliproxy:a1": "routable" },
      accountKindPlaces: { "openai:via:cliproxy:a1": { places: {} } },
    };
    const billing = describeTurnOnBilling(
      store,
      {
        providerId: "cliproxy",
        profileId: "cliproxy:default",
        providerStayedOff: true,
        accountStayedOff: false,
      },
      NOW,
      billingOpts,
    );
    expect(billing.entries.map((entry) => entry.profileId)).toContain("openai:via:cliproxy:a1");
    expect(billing.line).toContain("This can add to your bill:\nRouter OpenAI a1: ");
  });

  it("formats timed-paused siblings in operator local time and excludes permanently disabled siblings", () => {
    // NOW is 12:30Z -> +60m is 13:30Z -> 14:30 in Europe/Malta (CET = UTC+1)
    const timedUntil = NOW + 60 * 60_000;
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:new": {
          type: "api_key",
          provider: "openai",
          key: "k-new", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "New Key" },
        },
        "openai:parked": {
          type: "api_key",
          provider: "openai",
          key: "k-parked", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "Parked Key" },
        },
        "openai:permanent": {
          type: "api_key",
          provider: "openai",
          key: "k-perm", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "Permanent Off" },
        },
      },
      operatorDisabled: {
        "openai:parked": { setAt: NOW - 1000, until: timedUntil },
        "openai:permanent": { setAt: NOW - 1000 },
      },
      accountPlace: { "openai:parked": "routable" },
      accountKindPlaces: { "openai:parked": { places: {} } },
    };
    const billing = describeTurnOnBilling(
      store,
      {
        providerId: "openai",
        profileId: "openai:new",
        providerStayedOff: true,
        accountStayedOff: false,
      },
      NOW,
      { ...billingOpts, timeZone: "Europe/Malta" },
    );
    expect(billing.entries.map((entry) => entry.profileId)).toContain("openai:parked");
    expect(billing.entries.map((entry) => entry.profileId)).not.toContain("openai:permanent");
    expect(billing.line).toContain("Parked Key: paused until 14:30, then Arc uses it by itself for Chat");
    expect(billing.line).not.toContain("T13:30:00");
  });

  it("labels Flat rate accounts with per-use models and local Ollama with cloud models accurately without marking the whole account Pay per use", () => {
    const customStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "acme-llm:default": {
          type: "api_key",
          provider: "acme-llm",
          key: "k1", // secret-scan-ok: synthetic fixture
          metadata: { displayName: "Acme Custom" },
        },
      },
      ownerBilling: {
        "acme-llm:default": {
          default: { mode: "flat_rate", by: "operator", at: NOW_ISO },
          models: { "acme-pro": { mode: "pay_per_use", by: "operator", at: NOW_ISO } },
        },
      },
    };
    const customBilling = describeTurnOnBilling(
      customStore,
      { providerId: "acme-llm", profileId: "acme-llm:default", providerStayedOff: true, accountStayedOff: false },
      NOW,
      billingOpts,
    );
    expect(customBilling.line).toBe("This can add to your bill:\nAcme Custom: only with acme-pro");

    const ollamaStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "ollama:default": {
          type: "api_key",
          provider: "ollama",
          key: "ollama-local", // secret-scan-ok: synthetic local stand-in
        },
      },
    };
    // Also verifies configured Ollama `:cloud` models are detected even when discovery cache is empty.
    const ollamaBilling = describeTurnOnBilling(
      ollamaStore,
      { providerId: "ollama", profileId: "ollama:default", providerStayedOff: true, accountStayedOff: false },
      NOW,
      { ...billingOpts, readConfiguredModels: () => [{ id: "llama3.3:cloud" }, { id: "qwen3:8b" }] },
    );
    expect(ollamaBilling.line).toMatch(/: only with llama3\.3:cloud$/u);
  });

  it("reports when no affected account can bill per use", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a", // secret-scan-ok: synthetic fixture
          refresh: "r", // secret-scan-ok: synthetic fixture
          expires: NOW + 3_600_000,
          metadata: { displayName: "Plan", paidExtra: "off" },
        },
      },
    };
    const billing = describeTurnOnBilling(
      store,
      {
        providerId: "anthropic",
        profileId: "anthropic:plan",
        providerStayedOff: false,
        accountStayedOff: true,
      },
      NOW,
      billingOpts,
    );
    expect(billing.entries).toEqual([]);
    expect(billing.line).toBe("No account here can bill per use.");

    // The same plan, and nothing says whether use beyond it is charged: then nobody is told that nothing can bill.
    const plan = store.profiles["anthropic:plan"];
    const unsaid = describeTurnOnBilling(
      { ...store, profiles: { "anthropic:plan": { ...plan, metadata: { displayName: "Plan" } } } },
      { providerId: "anthropic", profileId: "anthropic:plan", providerStayedOff: false, accountStayedOff: true },
      NOW,
      billingOpts,
    );
    expect(unsaid.bills).toEqual([
      {
        account: "Plan",
        how: expect.stringMatching(
          /^Arc doesn't know whether it charges extra beyond your plan\. Arc uses it by itself for Chat/u,
        ),
      },
    ]);
    // Learned while the card waits: the card never showed it.
    expect(billingExpandedSinceCard(billing, unsaid)).toBe(true);
  });

  const signIn = (provider: string, extra: Partial<AuthProfileStore> = {}): AuthProfileStore => ({
    version: 1,
    profiles: {
      [`${provider}:plan`]: {
        type: "oauth",
        provider,
        access: "a", // secret-scan-ok: synthetic fixture
        refresh: "r", // secret-scan-ok: synthetic fixture
        expires: NOW + 3_600_000,
        metadata: { displayName: "Plan" },
      },
    },
    ...extra,
  });
  const billingOfProvider = (store: AuthProfileStore, providerId: string) =>
    describeTurnOnBilling(
      store,
      { providerId, profileId: `${providerId}:plan`, providerStayedOff: true, accountStayedOff: false },
      NOW,
      billingOpts,
    );

  it("doesn't say that no account can bill while one that stays off can", () => {
    const store = signIn("anthropic");
    const plan = store.profiles["anthropic:plan"];
    const key = { type: "api_key" as const, provider: "anthropic", key: "k1" }; // secret-scan-ok: synthetic fixture
    const profiles = {
      "anthropic:plan": { ...plan, metadata: { displayName: "Plan", paidExtra: "off" } },
      "anthropic:key": key,
    };
    for (const off of [
      { arcUse: { "anthropic:key": { allowed: false, by: "operator", at: NOW_ISO } } },
      { operatorDisabled: { "anthropic:key": { setAt: NOW - 1 } } },
    ] satisfies Array<Partial<AuthProfileStore>>) {
      const billing = billingOfProvider({ version: 1, profiles, ...off }, "anthropic");
      expect(billing.bills).toEqual([]);
      expect(billing.line).toBe("Nothing this turns on can bill per use.");
    }
  });

  it("says that a plan can charge extra where the catalogue knows it", () => {
    const billing = billingOfProvider(signIn("minimax-portal"), "minimax-portal");
    expect(billing.bills[0]?.how).toMatch(/^can charge extra beyond your plan/u);
    const unknown = billingOfProvider(signIn("anthropic"), "anthropic");
    expect(unknown.bills[0]?.how).toMatch(/^Arc doesn't know/u);
  });

  it("notices a plan that Arc starts to use by itself while the card waits", () => {
    const kept = (place: "routable" | "not_routable") =>
      billingOfProvider(
        signIn("anthropic", {
          accountPlace: { "anthropic:plan": place },
          accountKindPlaces: { "anthropic:plan": { places: {} } },
        }),
        "anthropic",
      );
    const picked = kept("not_routable");
    const byItself = kept("routable");
    expect(byItself.entries[0]?.automaticKinds).toContain("Chat");
    expect(picked.entries[0]?.automaticKinds).not.toContain("Chat");
    expect(billingExpandedSinceCard(picked, byItself)).toBe(true);
  });

  it("detects when billing exposure expands after the card was raised", () => {
    const base = {
      entries: [
        {
          profileId: "openai:work",
          accountName: "Work API",
          phrase: "pay_per_use" as const,
          automaticKinds: ["Chat"],
          pickOnlyKinds: ["Making images"],
          parkedUntil: NOW + 60_000,
        },
      ],
      bills: [],
      line: "",
    };
    expect(billingExpandedSinceCard(base, base)).toBe(false);
    expect(
      billingExpandedSinceCard(base, {
        ...base,
        entries: [{ ...base.entries[0], automaticKinds: ["Chat", "Making images"] }],
      }),
    ).toBe(true);
    expect(
      billingExpandedSinceCard(base, {
        ...base,
        entries: [{ ...base.entries[0], automaticHarnesses: ["Claude Code"] }],
      }),
    ).toBe(true);
    expect(
      billingExpandedSinceCard(base, {
        ...base,
        entries: [{ ...base.entries[0], pickOnlyKinds: ["Making images", "Web search"] }],
      }),
    ).toBe(true);
    expect(
      billingExpandedSinceCard(base, {
        ...base,
        entries: [{ ...base.entries[0], parkedUntil: undefined }],
      }),
    ).toBe(true);
    expect(
      billingExpandedSinceCard(base, {
        ...base,
        entries: [
          ...base.entries,
          {
            profileId: "openai:extra",
            accountName: "Extra API",
            phrase: "pay_per_use",
            automaticKinds: ["Chat"],
            pickOnlyKinds: [],
          },
        ],
      }),
    ).toBe(true);
  });
});

describe("askOperatorToTurnOnAfterConnect", () => {
  const STORE: AuthProfileStore = {
    version: 1,
    profiles: {
      "openai:work": {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "vault", provider: "player-one", id: "key-1" },
        metadata: { displayName: "Work API" },
      },
    },
    operatorDisabled: { "openai:work": { setAt: NOW - 1000 } },
    accountPlace: { "openai:work": "routable" },
    accountKindPlaces: { "openai:work": { places: {} } },
  };

  beforeEach(() => {
    clearTakeOnCardsForTest();
    recorded.logs = [];
  });

  it("returns immediately without blocking and turns on both provider and account on the operator's yes", async () => {
    const r = rig(STORE);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    expect(asked.note).toContain("I asked the operator on a card");
    expect(r.enableProvider).not.toHaveBeenCalled();
    expect(r.enableAccount).not.toHaveBeenCalled();
    expect(r.asks[0]?.operatorOnly).toBe(true);
    expect(r.asks[0]?.line).toContain('Turn provider "OpenAI" and account "Work API" back on?');
    expect(r.asks[0]?.line).toContain("both stayed off. Once on, they stay on until you turn them off.");
    expect(r.asks[0]?.line).toContain("\nThis can add to your bill:\nWork API: Arc uses it by itself for Chat");

    await r.answer(asked.approvalId, true);
    expect(r.enableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(r.enableAccount).toHaveBeenCalledExactlyOnceWith("openai:work");
    expect(r.afterEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "openai",
        profileId: "openai:work",
        enabledProvider: true,
        enabledAccount: true,
      }),
    );
    expect(r.notes).toEqual([
      {
        event: "completed",
        text: 'The operator said yes on the card, and provider "OpenAI" and account "Work API" are back on. Continue the task.',
      },
    ]);
    expect(r.outcomes).toEqual([["turned_on", undefined]]);
    expect(recorded.logs.some((line) => line.includes("evt=provider-turn-on-approved-by-card"))).toBe(true);
  });

  it("warns on the card when saying yes will end a Player One free trial", async () => {
    const trialStore: AuthProfileStore = {
      ...STORE,
      profiles: {
        ...STORE.profiles,
        "player-one-trial:plan-trial": {
          type: "api_key",
          provider: "player-one-trial",
          keyRef: { source: "vault", provider: "player-one", id: "trial-1" },
        },
      },
    };
    const r = rig(trialStore);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    expect(r.asks[0]?.line).toContain("Saying yes ends your Player One free trial.");
  });

  it.each([
    ["volcengine-plan", "volcengine"],
    ["byteplus-plan", "byteplus"],
  ] as const)(
    "warns about ending the Player One free trial when turning on %s whose switched-off set holds the plan spelling",
    (planProviderId, baseProviderId) => {
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [`${planProviderId}:default`]: {
            type: "api_key",
            provider: planProviderId,
            keyRef: { source: "vault", provider: "player-one", id: "plan-key-1" },
          },
          "player-one-trial:plan-trial": {
            type: "api_key",
            provider: "player-one-trial",
            keyRef: { source: "vault", provider: "player-one", id: "trial-1" },
          },
        },
        accountPlace: { [`${planProviderId}:default`]: "routable" },
        accountKindPlaces: { [`${planProviderId}:default`]: { places: {} } },
      };
      const rows = [{ id: planProviderId, type: planProviderId, enabled: false, discovery: false }];
      expect(
        wouldTurnOnEndPlayerOneFreeTrial({
          store,
          rows,
          target: {
            providerId: baseProviderId,
            profileId: `${planProviderId}:default`,
            providerStayedOff: true,
            accountStayedOff: false,
          },
          now: NOW,
          switchedOffProviders: new Set([planProviderId]),
        }),
      ).toBe(true);
      expect(
        wouldTurnOnEndPlayerOneFreeTrial({
          store,
          rows,
          target: {
            providerId: planProviderId,
            profileId: `${planProviderId}:default`,
            providerStayedOff: true,
            accountStayedOff: false,
          },
          now: NOW,
          switchedOffProviders: new Set([planProviderId]),
        }),
      ).toBe(true);
    },
  );

  it("reports truthfully on yes when the account is still switched off under Use in Arc", async () => {
    const offInArcStore: AuthProfileStore = {
      ...STORE,
      arcUse: { "openai:work": { allowed: false, by: "operator", at: new Date(NOW - 500).toISOString() } },
    };
    const r = rig(offInArcStore);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: false,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    await r.answer(asked.approvalId, true);
    expect(r.enableAccount).toHaveBeenCalledExactlyOnceWith("openai:work");
    expect(r.notes[0]?.event).toBe("completed");
    expect(r.notes[0]?.text).toContain("is no longer turned off");
    expect(r.notes[0]?.text).toContain('switched off under "Use in Arc" in Admin → Accounts & Pools');
    expect(r.notes[0]?.text).not.toContain("is back on. Continue the task.");
    expect(r.outcomes).toEqual([["on_account_still_off", undefined]]);
  });

  it.each([
    [false, "denied", "said no on the card", "kept_off"],
    [null, "expired", "did not answer the card in time", "expired"],
  ] as const)(
    "keeps the target off on %s and notifies the chat that the saved key was kept",
    async (yes, event, words, outcome) => {
      const r = rig(STORE);
      const asked = await askOperatorToTurnOnAfterConnect(
        {
          providerId: "openai",
          profileId: "openai:work",
          providerStayedOff: false,
          accountStayedOff: true,
          savedKind: "key",
        },
        CTX,
        r.deps,
      );
      expect(asked.ok).toBe(true);
      if (!asked.ok) {
        throw new Error("expected ok");
      }
      await r.answer(asked.approvalId, yes);
      expect(r.enableProvider).not.toHaveBeenCalled();
      expect(r.enableAccount).not.toHaveBeenCalled();
      expect(r.notes[0]?.event).toBe(event);
      expect(r.notes[0]?.text).toContain(words);
      expect(r.notes[0]?.text).toContain("The saved key was kept.");
      expect(r.outcomes).toEqual([[outcome, undefined]]);
    },
  );

  it("refuses as failed if a new billable account appeared before the operator answered yes", async () => {
    const r = rig(STORE);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: false,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    r.setStore({
      ...STORE,
      profiles: {
        ...STORE.profiles,
        "openai:extra": { type: "api_key", provider: "openai", key: "k2" }, // secret-scan-ok: synthetic fixture
      },
    });
    await r.answer(asked.approvalId, true);
    expect(r.enableProvider).not.toHaveBeenCalled();
    expect(r.notes[0]?.event).toBe("failed");
    expect(r.notes[0]?.text).toContain("what can bill");
    expect(r.outcomes).toEqual([["not_turned_on", "billing_changed"]]);
  });

  it("refuses to turn on a router if a new billable virtual account appeared behind it before yes", async () => {
    const routerStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key",
          provider: "cliproxy",
          keyRef: { source: "vault", provider: "player-one", id: "router-key-1" },
        },
      },
      ownerBilling: {
        "cliproxy:default": { default: { mode: "flat_rate", by: "operator", at: NOW_ISO } },
      },
    };
    const r = rig(routerStore, [
      { id: "cliproxy", type: "cliproxy", baseUrl: "https://router.example.test/v1", enabled: false, discovery: true },
    ]);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "cliproxy",
        profileId: "cliproxy:default",
        providerStayedOff: true,
        accountStayedOff: false,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    r.setStore({
      ...routerStore,
      profiles: {
        ...routerStore.profiles,
        "openai:via:cliproxy:a2": {
          type: "api_key",
          provider: "openai",
          key: "router-key", // secret-scan-ok: synthetic fixture
          accountKind: "api",
          servedModels: ["gpt-5"],
          servedKinds: ["chat"],
          display: { status: "active" },
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a2",
            ref: "a2",
            label: "CLIProxyAPI",
          },
        },
      },
    });
    await r.answer(asked.approvalId, true);
    expect(r.enableProvider).not.toHaveBeenCalled();
    expect(r.notes[0]?.event).toBe("failed");
    expect(r.notes[0]?.text).toContain("what can bill");
    expect(r.outcomes).toEqual([["not_turned_on", "billing_changed"]]);
  });

  it("refuses to turn on if provider endpoint, credential ref, disable state, or affected accounts changed before yes (including account-only cards)", async () => {
    // 1. Endpoint baseUrl changed on provider-off card
    const r1 = rig(STORE);
    const a1 = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: false,
        savedKind: "key",
      },
      CTX,
      r1.deps,
    );
    expect(a1.ok).toBe(true);
    if (!a1.ok) {
      throw new Error("expected ok");
    }
    r1.setRows([
      { id: "openai", type: "openai", baseUrl: "https://other.example/v1", enabled: false, discovery: false },
    ]);
    await r1.answer(a1.approvalId, true);
    expect(r1.enableProvider).not.toHaveBeenCalled();
    expect(r1.notes[0]?.event).toBe("failed");
    expect(r1.notes[0]?.text).toContain("changed since you asked");
    expect(r1.outcomes).toEqual([["not_turned_on", "changed"]]);

    // 1b. Endpoint baseUrl changed on account-only card (provider row was already enabled)
    const r1b = rig(STORE, [
      { id: "openai", type: "openai", baseUrl: "https://api.openai.com/v1", enabled: true, discovery: false },
    ]);
    const a1b = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: false,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r1b.deps,
    );
    expect(a1b.ok).toBe(true);
    if (!a1b.ok) {
      throw new Error("expected ok");
    }
    r1b.setRows([
      { id: "openai", type: "openai", baseUrl: "https://mutated.example/v1", enabled: true, discovery: false },
    ]);
    await r1b.answer(a1b.approvalId, true);
    expect(r1b.enableAccount).not.toHaveBeenCalled();
    expect(r1b.notes[0]?.event).toBe("failed");
    expect(r1b.notes[0]?.text).toContain("changed since you asked");

    // 2. Target credential swapped
    const r2 = rig(STORE);
    const a2 = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: false,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r2.deps,
    );
    expect(a2.ok).toBe(true);
    if (!a2.ok) {
      throw new Error("expected ok");
    }
    r2.setStore({
      ...STORE,
      profiles: {
        "openai:work": {
          type: "api_key",
          provider: "openai",
          keyRef: { source: "vault", provider: "player-one", id: "key-2" },
          metadata: { displayName: "Work API" },
        },
      },
    });
    await r2.answer(a2.approvalId, true);
    expect(r2.enableAccount).not.toHaveBeenCalled();
    expect(r2.notes[0]?.event).toBe("failed");

    // 3. Standing operator disable timestamp changed
    const r3 = rig(STORE);
    const a3 = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: false,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r3.deps,
    );
    expect(a3.ok).toBe(true);
    if (!a3.ok) {
      throw new Error("expected ok");
    }
    r3.setStore({
      ...STORE,
      operatorDisabled: { "openai:work": { setAt: NOW + 5000 } },
    });
    await r3.answer(a3.approvalId, true);
    expect(r3.enableAccount).not.toHaveBeenCalled();
    expect(r3.notes[0]?.event).toBe("failed");

    // 4. Another sign-in appeared before yes
    const r4 = rig(STORE);
    const a4 = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: false,
        savedKind: "key",
      },
      CTX,
      r4.deps,
    );
    expect(a4.ok).toBe(true);
    if (!a4.ok) {
      throw new Error("expected ok");
    }
    r4.setStore({
      ...STORE,
      profiles: {
        ...STORE.profiles,
        "openai:sub": {
          type: "oauth",
          provider: "openai",
          access: "a", // secret-scan-ok: synthetic fixture
          refresh: "r", // secret-scan-ok: synthetic fixture
          expires: NOW + 3_600_000,
        },
      },
    });
    await r4.answer(a4.approvalId, true);
    expect(r4.enableProvider).not.toHaveBeenCalled();
    expect(r4.notes[0]?.event).toBe("failed");
    expect(r4.outcomes).toEqual([["not_turned_on", "billing_changed"]]);
  });

  it("rolls back the provider switch if enabling the account fails after enabling the provider", async () => {
    const r = rig(STORE);
    r.enableAccount.mockResolvedValueOnce(false);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    await r.answer(asked.approvalId, true);
    expect(r.enableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(r.enableAccount).toHaveBeenCalledExactlyOnceWith("openai:work");
    expect(r.disableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(r.afterEnabled).not.toHaveBeenCalled();
    expect(r.notes[0]?.event).toBe("failed");
    expect(r.outcomes).toEqual([["not_turned_on", "failed"]]);
  });

  it("names alias provider rows on the card when turning on affects more than one stored row id", async () => {
    const r = rig(STORE, [
      { id: "openai", type: "openai", enabled: false, discovery: false },
      { id: "openai-legacy", type: "openai", enabled: false, discovery: false },
    ]);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: false,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    expect(asked.ok).toBe(true);
    expect(r.asks[0]?.line).toContain("(also turns on: openai-legacy)");
    // The page's heading doesn't name them, so its text does.
    expect(r.facts[0]?.body).toContain("This also turns on: openai-legacy.");
  });

  it.each([
    [true, false, "provider"],
    [false, true, "account"],
    [true, true, "both"],
  ] as const)(
    "gives the page its facts, with all the sentence says after the question (provider off %s, account off %s)",
    async (providerStayedOff, accountStayedOff, target) => {
      // An account that is off by itself isn't listed while only its provider is asked about.
      const r = rig(accountStayedOff ? STORE : { ...STORE, operatorDisabled: undefined });
      await askOperatorToTurnOnAfterConnect(
        { providerId: "openai", profileId: "openai:work", providerStayedOff, accountStayedOff, savedKind: "sign_in" },
        CTX,
        r.deps,
      );
      const line = r.asks[0]?.line ?? "";
      expect(r.facts[0]).toEqual({
        target,
        provider: "openai",
        providerName: "OpenAI",
        account: "Work API",
        saved: "sign_in",
        body: line.slice(line.indexOf("? ") + 2, line.indexOf("\n")),
        bills: [{ account: "Work API", how: expect.stringMatching(/^Arc uses it by itself for Chat/u) }],
      });
      const listed = r.facts[0]?.bills.map((bill) => `${bill.account}: ${bill.how}`);
      expect(line.split("\n").slice(2)).toEqual(listed);
      expect(r.facts[0]?.body).toMatch(
        /^The new sign-in .*was saved, and .* stayed off\. .*until you turn (it|them) off\.$/u,
      );
    },
  );

  const PROVIDER_ONLY = {
    providerId: "openai",
    profileId: "openai:work",
    providerStayedOff: true,
    accountStayedOff: false,
    savedKind: "key" as const,
  };
  const row = (enabled: boolean, id = "openai"): TurnOnProviderRow => ({
    id,
    type: "openai",
    baseUrl: "https://api.openai.com/v1",
    enabled,
    discovery: false,
  });
  const raise = async (r: ReturnType<typeof rig>, target: Parameters<typeof askOperatorToTurnOnAfterConnect>[0]) => {
    const asked = await askOperatorToTurnOnAfterConnect(target, CTX, r.deps);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    return asked.approvalId;
  };

  it.each([[true], [false], [null]])(
    "says that it is on when the operator turned it on while the card waited (answer: %s)",
    async (yes) => {
      const r = rig(STORE);
      const id = await raise(r, PROVIDER_ONLY);
      r.setRows([row(true)]);
      await r.answer(id, yes);
      expect(r.outcomes).toEqual([["already_on", undefined]]);
      expect(r.notes[0]?.text).toContain('provider "OpenAI" is on: somebody turned it on while the card waited');
      expect(r.notes[0]?.text).not.toMatch(/stay(s|ed) off|Nothing was changed/u);
      expect(r.enableProvider).not.toHaveBeenCalled();
    },
  );

  it.each([[true], [false], [null]])("claims nothing when the state can't be read (answer: %s)", async (yes) => {
    const r = rig(STORE);
    const id = await raise(r, { ...PROVIDER_ONLY, accountStayedOff: true });
    r.deps.providerRows.mockImplementation(() => {
      throw new Error("providers store unavailable");
    });
    if (yes) {
      // Read once for the check at the yes, which refuses; the state after it can't be read any more.
      r.deps.providerRows.mockImplementationOnce(() => [{ ...row(false), baseUrl: "https://changed.example" }]);
    }
    await r.answer(id, yes);
    expect(r.outcomes).toEqual([["unknown", undefined]]);
    expect(r.notes[0]?.text).toContain("could not be confirmed");
  });

  it("claims nothing when the undo doesn't hold", async () => {
    const r = rig(STORE);
    r.enableProvider.mockImplementation(() => {
      r.setRows([row(true)]);
      return true;
    });
    r.enableAccount.mockResolvedValueOnce(false);
    r.disableProvider.mockImplementation(() => {
      throw new Error("providers store unavailable");
    });
    await r.answer(await raise(r, { ...PROVIDER_ONLY, accountStayedOff: true }), true);
    expect(r.outcomes).toEqual([["unknown", undefined]]);
  });

  it.each([
    [true, ["not_turned_on", "failed"]],
    [false, ["unknown", undefined]],
  ])("undoes a switch that broke off halfway, and says so if that didn't hold (held: %s)", async (held, outcome) => {
    const r = rig(STORE, [row(false), row(false, "openai-legacy")]);
    r.enableProvider.mockImplementation(() => {
      r.setRows([row(true), row(false, "openai-legacy")]);
      throw new Error("busy");
    });
    r.disableProvider.mockImplementation(() => {
      if (held) {
        r.setRows([row(false), row(false, "openai-legacy")]);
      }
      return held;
    });
    await r.answer(await raise(r, PROVIDER_ONLY), true);
    expect(r.disableProvider).toHaveBeenCalledExactlyOnceWith("openai");
    expect(r.outcomes).toEqual([outcome]);
  });

  it("says that it is on when a write that was reported as failed is there", async () => {
    const r = rig(STORE);
    r.enableAccount.mockImplementationOnce(async () => {
      r.setStore({ ...STORE, operatorDisabled: undefined });
      return false;
    });
    await r.answer(await raise(r, { ...PROVIDER_ONLY, providerStayedOff: false, accountStayedOff: true }), true);
    expect(r.outcomes).toEqual([["turned_on", undefined]]);
    expect(r.afterEnabled).toHaveBeenCalledWith(expect.objectContaining({ enabledAccount: true }));
  });

  it("says so when the account is no longer there on a yes", async () => {
    const r = rig(STORE);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: false,
        accountStayedOff: true,
        savedKind: "key",
      },
      CTX,
      r.deps,
    );
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    r.setStore({ ...STORE, profiles: {} });
    await r.answer(asked.approvalId, true);
    expect(r.enableAccount).not.toHaveBeenCalled();
    expect(r.outcomes).toEqual([["not_turned_on", "missing"]]);
  });

  it("returns no_session with fallback instructions when no chat session exists", async () => {
    const r = rig(STORE);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: true,
        accountStayedOff: false,
        savedKind: "key",
      },
      { ...CTX, sessionKey: "" },
      r.deps,
    );
    expect(asked.ok).toBe(false);
    if (asked.ok) {
      throw new Error("expected failure");
    }
    expect(asked.error).toBe("no_session");
    expect(asked.note).toContain("/admin/accounts");
    expect(r.asks).toEqual([]);
  });

  it("uses stand-in account text for a sandboxed caller while showing full details to the operator", async () => {
    const r = rig(STORE);
    const asked = await askOperatorToTurnOnAfterConnect(
      {
        providerId: "openai",
        profileId: "openai:work",
        providerStayedOff: false,
        accountStayedOff: true,
        savedKind: "key",
      },
      { ...CTX, sandboxed: true },
      r.deps,
    );
    expect(asked.ok).toBe(true);
    if (!asked.ok) {
      throw new Error("expected ok");
    }
    expect(r.asks[0]?.line).toContain("Work API");
    expect(asked.note).not.toContain("Work API");
  });
});

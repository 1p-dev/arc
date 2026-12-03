import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { clearRouterManagementViews, setRouterManagementView } from "../../agents/providers/router-management-view.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import type { RoutingRule } from "../../config/types.model-routing.js";
import { harnessPoolList, usableListedAccounts, type HarnessPoolRecord } from "./list.js";
import {
  clearRouterConnectionHealthForTests,
  isRouterConnectionUnreachable,
  markRouterConnectionHealthy,
  markRouterConnectionUnreachable,
} from "./router-connection-health.js";
import { forgetStickyAccountsForTests, rememberStickyAccount } from "./sticky.js";
import { defaultHarnessPoolViewDeps, readHarnessPoolView, type HarnessPoolViewDeps } from "./view.js";

// What the Admin Harnesses page reads for one harness: the rule the pool reads, each provider's accounts as the pool
// sees them, and the harness's sessions with the account each is on. The store, the rule and the sessions are the
// test's own; the pool's standing and sticky memory are the real ones.

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function oauth(name: string) {
  return {
    type: "oauth",
    provider: "anthropic",
    access: `tok-${name}`,
    refresh: "r",
    expires: NOW + HOUR,
    metadata: { displayName: name },
  };
}

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: { "anthropic-a": oauth("work"), "anthropic-b": oauth("home") },
    order: { anthropic: ["anthropic-a", "anthropic-b"] },
    usageStats: { "anthropic-a": { usageCooldownUntil: NOW + 3 * HOUR, usageCooldownReason: "5h-limit" } },
  } as unknown as AuthProfileStore;
}

function acp(over: Partial<SessionAcpMeta>): SessionAcpMeta {
  return {
    backend: "acpx",
    agent: "claude",
    runtimeSessionName: "rt",
    mode: "persistent",
    state: "idle",
    lastActivityAt: NOW - HOUR,
    ...over,
  };
}

const rule: RoutingRule = {
  id: "harness-claude",
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5[high]"] },
  onLimit: "wait",
};

// The harness's list, read by the real rules over a record of the test's own: Anthropic's plan accounts are Claude
// Code's family.
let record: HarnessPoolRecord | undefined;

function deps(over: Partial<HarnessPoolViewDeps> = {}): HarnessPoolViewDeps {
  const rows: Array<{ sessionKey: string; entry: SessionEntry; acp: SessionAcpMeta }> = [
    {
      sessionKey: "agent:claude:acp:older",
      entry: { sessionId: "s1", updatedAt: 1, label: "Build lane" } as SessionEntry,
      acp: acp({ state: "running", lastActivityAt: NOW - 2 * HOUR }),
    },
    {
      sessionKey: "agent:claude:acp:newer",
      entry: { sessionId: "s2", updatedAt: 1 } as SessionEntry,
      acp: acp({ waiting: { until: NOW + 3 * HOUR, since: NOW - 60_000, reason: "all-accounts-resting" } }),
    },
    {
      sessionKey: "agent:codex:acp:other",
      entry: { sessionId: "s3", updatedAt: 1 } as SessionEntry,
      acp: acp({ agent: "codex" }),
    },
  ];
  return {
    now: NOW,
    store,
    findRule: (harness) => (harness === "claude" ? rule : undefined),
    ruleModels: (r) => ("models" in r.use ? (r.use.models ?? []) : []),
    // The router's reading of an entry, doubled: a bare id the catalogue knows names its provider too.
    providerOfEntry: (entry) => {
      const ref = entry.replace(/\[[a-z]+\]$/, "").replace(/@.*$/, "");
      return ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : ref.startsWith("claude-") ? "anthropic" : undefined;
    },
    sessions: async () => rows,
    seatKeysOf: (sessionKey) => (sessionKey === "agent:claude:acp:older" ? ["ak_older"] : []),
    hasLiveTurn: (sessionKey) => sessionKey === "agent:claude:acp:older",
    readList: (harness, s) =>
      harnessPoolList({ harness, record, store: s, familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []) }),
    ...over,
  };
}

afterEach(() => {
  forgetStickyAccountsForTests();
  clearRouterManagementViews();
  clearRouterConnectionHealthForTests();
  record = undefined;
});

describe("a harness's pool as the Admin Harnesses page reads it", () => {
  it("gives the rule as stored, its option at a limit, and the accounts of its models' provider with where each stands", async () => {
    const view = await readHarnessPoolView("claude", deps());

    expect(view).toMatchObject({ harness: "claude", scope: "harness:claude", rule, onLimit: "wait", now: NOW });
    expect(view.pools.map((pool) => pool.provider)).toEqual(["anthropic"]);
    // In the order the pool reads them (the selector's, which may put a resting account last).
    expect(view.pools[0]?.accounts).toHaveLength(2);
    expect(view.pools[0]?.accounts).toEqual(
      expect.arrayContaining([
        { profileId: "anthropic-a", label: "work", canBill: false, restingUntil: NOW + 3 * HOUR, reason: "5h-limit" },
        { profileId: "anthropic-b", label: "home", canBill: false },
      ]),
    );
  });

  it("lists the harness's own sessions, newest first, with the account its key is on and the wait it records", async () => {
    rememberStickyAccount("ak_older", "anthropic", "anthropic-b");

    const view = await readHarnessPoolView("claude", deps());

    expect(view.sessions).toEqual([
      {
        sessionKey: "agent:claude:acp:newer",
        state: "idle",
        mode: "persistent",
        liveTurn: false,
        lastActivityAt: NOW - HOUR,
        accounts: [],
        waiting: { until: NOW + 3 * HOUR, since: NOW - 60_000, reason: "all-accounts-resting" },
      },
      {
        sessionKey: "agent:claude:acp:older",
        label: "Build lane",
        state: "running",
        mode: "persistent",
        liveTurn: true,
        lastActivityAt: NOW - 2 * HOUR,
        accounts: [{ provider: "anthropic", profileId: "anthropic-b" }],
      },
    ]);
  });

  it("with no rule, reads the harness's own provider and falls over at a limit", async () => {
    const view = await readHarnessPoolView("claude", deps({ findRule: () => undefined }));

    expect(view.rule).toBeNull();
    expect(view.onLimit).toBe("fallover");
    expect(view.pools.map((pool) => pool.provider)).toEqual(["anthropic"]);
  });

  it("reads the providers of the rule's chain in order and once each, a bare id and a role's provider included", async () => {
    const chained: RoutingRule = {
      ...rule,
      use: { models: ["openai/gpt-5.5", "claude-opus-5-5", "openai/gpt-5.5-mini@work[low]"] },
    };
    const byChain = await readHarnessPoolView("claude", deps({ findRule: () => chained }));
    expect(byChain.pools.map((pool) => pool.provider)).toEqual(["openai", "anthropic"]);

    const byRole: RoutingRule = { ...rule, use: { role: "coding", provider: "kimi" } };
    const view = await readHarnessPoolView("kimi", deps({ findRule: () => byRole }));
    expect(view.pools.map((pool) => pool.provider)).toEqual(["kimi"]);
  });

  it("shows no account a session's key was on once that account left the pool, and still shows the rest", async () => {
    rememberStickyAccount("ak_older", "anthropic", "anthropic-gone");

    const view = await readHarnessPoolView(
      "claude",
      deps({
        seatKeysOf: () => {
          throw new Error("seat keys unreadable");
        },
      }),
    );
    expect(view.sessions.every((session) => session.accounts.length === 0)).toBe(true);
    expect(view.pools[0]?.accounts).toHaveLength(2);

    const gone = await readHarnessPoolView("claude", deps());
    expect(gone.sessions.find((session) => session.sessionKey === "agent:claude:acp:older")?.accounts).toEqual([]);
  });

  it("gives the harness's own list in its order with where each stands, and what could be added with how it bills", async () => {
    const withKey = (): AuthProfileStore =>
      ({
        ...store(),
        profiles: {
          ...store().profiles,
          "openai:key": { type: "api_key", provider: "openai", key: "sk-test" }, // secret-scan-ok: a test fixture
          "anthropic-key": { type: "api_key", provider: "anthropic", key: "sk-test" }, // secret-scan-ok: a test fixture
        },
      }) as unknown as AuthProfileStore;
    record = {
      accounts: [
        { profileId: "anthropic-b" },
        { profileId: "anthropic-a" },
        // An account that bills with no yes: listed as needing the operator's OK, and never walked.
        { profileId: "anthropic-key" },
      ],
    };

    const view = await readHarnessPoolView("claude", deps({ store: withKey }));

    expect(view.list.map((entry) => [entry.profileId, entry.state, entry.served])).toEqual([
      ["anthropic-b", "ready", true],
      ["anthropic-a", "cooling", true],
      ["anthropic-key", "needs-ok", true],
    ]);
    expect(view.list[1]).toMatchObject({
      family: true,
      canBill: false,
      restingUntil: NOW + 3 * HOUR,
      reason: "5h-limit",
      label: "work",
    });
    expect(view.pools[0]?.accounts.map((account) => account.profileId)).toEqual(["anthropic-b", "anthropic-a"]);
    expect(view.addable).toEqual([
      {
        profileId: "openai:key",
        provider: "openai",
        phrase: "pay_per_use",
        canBill: true,
        served: false,
        // Which key it holds, as a fingerprint the card carries, so another key under the same id is asked again.
        fingerprint: expect.stringMatching(/^key:[0-9a-f]{16}$/),
      },
    ]);
  });

  it("walks no account someone took out of the list", async () => {
    record = { accounts: [], out: ["anthropic-a"] };

    const view = await readHarnessPoolView("claude", deps());

    expect(view.pools[0]?.accounts.map((account) => account.profileId)).toEqual(["anthropic-b"]);
    expect(view.addable.map((account) => account.profileId)).toEqual(["anthropic-a"]);
  });

  it("attaches routerAccount facts, computes accurate served flags, and pins live sessions to router-derived accounts", async () => {
    setRouterManagementView("cliproxy", {
      observedAt: NOW,
      accounts: [
        {
          ref: "r-claude",
          prefix: "a1",
          type: "claude",
          signIn: true,
          label: "Frank",
          email: "frank@example.com", // pii-ok: fake
          plan: "max",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "claude-opus-5-5" }],
        },
        {
          ref: "r-codex",
          prefix: "a6",
          type: "codex",
          signIn: true,
          label: "SENT",
          email: "sent@example.com", // pii-ok: fake
          plan: "plus",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "gpt-6.2-sol" }],
        },
        {
          ref: "r-off",
          prefix: "a3",
          type: "claude",
          signIn: true,
          label: "Paused Claude",
          email: "paused@example.com", // pii-ok: fake
          disabled: true,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [],
        },
        {
          ref: "r-empty",
          prefix: "a4",
          type: "claude",
          signIn: true,
          label: "No Models",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [],
        },
      ],
    });
    const routerStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          ...store().profiles,
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { displayName: "CLIProxyAPI" },
          },
          "cliproxy:a1": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1", displayName: "Frank" },
          },
          "cliproxy:a6": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a6", displayName: "SENT" },
          },
          "cliproxy:a3": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a3", displayName: "Paused Claude" },
          },
          "cliproxy:a4": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a4", displayName: "No Models" },
          },
        },
        ownerBilling: {
          "cliproxy:default": { default: { mode: "flat_rate", setAt: NOW - HOUR } },
        },
      }) as unknown as AuthProfileStore;

    record = {
      accounts: [
        { profileId: "anthropic-b" },
        { profileId: "cliproxy:a1" },
        { profileId: "cliproxy:a3" },
        { profileId: "cliproxy:a4" },
      ],
      out: ["anthropic-a"],
    };
    rememberStickyAccount("ak_older", "anthropic", "cliproxy:a1");

    const view = await readHarnessPoolView("claude", deps({ store: routerStore }));

    const a1 = view.list.find((e) => e.profileId === "cliproxy:a1");
    expect(a1).toMatchObject({
      served: true,
      state: "ready",
      routerAccount: {
        prefix: "a1",
        type: "claude",
        plan: "max",
        email: "frank@example.com",
        routerLabel: "CLIProxyAPI",
      },
    });
    const a3 = view.list.find((e) => e.profileId === "cliproxy:a3");
    expect(a3?.routerAccount).toMatchObject({ prefix: "a3", disabledInRouter: true });
    expect(a3?.routerAccount?.notServing).toBeUndefined();
    const a4 = view.list.find((e) => e.profileId === "cliproxy:a4");
    expect(a4).toMatchObject({ served: false, routerAccount: { prefix: "a4", notServing: true } });

    // Mismatched router account (Codex on Claude Code) is honestly served: false in addable.
    const a6 = view.addable.find((e) => e.profileId === "cliproxy:a6");
    expect(a6).toMatchObject({
      served: false,
      routerAccount: {
        prefix: "a6",
        type: "codex",
        plan: "plus",
        email: "sent@example.com",
        routerLabel: "CLIProxyAPI",
      },
    });

    // Live session pinned to cliproxy:a1 appears in pools and sessions[].accounts.
    expect(view.pools[0]?.accounts.map((a) => a.profileId)).toContain("cliproxy:a1");
    expect(view.sessions.find((s) => s.sessionKey === "agent:claude:acp:older")?.accounts).toEqual([
      { provider: "anthropic", profileId: "cliproxy:a1" },
    ]);

    // Explicit cliproxy/<modelId> rule checks each router account's served models rather than marking all cliproxy accounts served.
    const explicitRule: RoutingRule = { ...rule, use: { models: ["cliproxy/gpt-6.2-sol"] } };
    const explicitView = await readHarnessPoolView(
      "claude",
      deps({ store: routerStore, findRule: () => explicitRule }),
    );
    expect(explicitView.list.find((e) => e.profileId === "cliproxy:a1")?.served).toBe(false);
    expect(explicitView.addable.find((e) => e.profileId === "cliproxy:a6")?.served).toBe(true);

    // Cold management view: derived profiles still emit minimal routerAccount with notServing: true (never read as pooled).
    clearRouterManagementViews();
    const coldView = await readHarnessPoolView("claude", deps({ store: routerStore }));
    expect(coldView.list.find((e) => e.profileId === "cliproxy:a1")).toMatchObject({
      served: false,
      routerAccount: { prefix: "a1", routerLabel: "CLIProxyAPI", notServing: true },
    });
    expect(coldView.addable.find((e) => e.profileId === "cliproxy:default")?.routerAccount).toBeUndefined();
  });

  it("wires isRouterConnectionUnreachable in defaultHarnessPoolViewDeps and emits routerDown during backoff", async () => {
    const defaultDeps = defaultHarnessPoolViewDeps(
      {},
      {
        sessions: async () => [],
        seatKeysOf: () => [],
        hasLiveTurn: () => false,
      },
    );
    expect(defaultDeps.isRouterDown).toBe(isRouterConnectionUnreachable);

    setRouterManagementView("cliproxy", {
      observedAt: NOW,
      accounts: [
        {
          ref: "r-claude",
          prefix: "a1",
          type: "claude",
          signIn: true,
          label: "Frank",
          plan: "max",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "claude-opus-5-5" }],
        },
        {
          ref: "r-codex",
          prefix: "a6",
          type: "codex",
          signIn: true,
          label: "SENT",
          plan: "plus",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "gpt-6.2-sol" }],
        },
      ],
    });
    const routerStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          ...store().profiles,
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { displayName: "CLIProxyAPI" },
          },
          "cliproxy:a1": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1", displayName: "Frank" },
          },
          "cliproxy:a6": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a6", displayName: "SENT" },
          },
        },
        ownerBilling: {
          "cliproxy:default": { default: { mode: "flat_rate", setAt: NOW - HOUR } },
        },
      }) as unknown as AuthProfileStore;
    record = { accounts: [{ profileId: "cliproxy:a1" }], out: ["anthropic-a", "anthropic-b"] };

    markRouterConnectionUnreachable("cliproxy:default", NOW);
    const downView = await readHarnessPoolView(
      "claude",
      deps({ store: routerStore, isRouterDown: defaultDeps.isRouterDown }),
    );
    expect(downView.list.find((e) => e.profileId === "cliproxy:a1")?.routerAccount?.routerDown).toBe(true);
    expect(downView.addable.find((e) => e.profileId === "cliproxy:a6")?.routerAccount?.routerDown).toBe(true);

    // Still reports routerDown when the cached management view is cold.
    clearRouterManagementViews();
    const coldDownView = await readHarnessPoolView(
      "claude",
      deps({ store: routerStore, isRouterDown: defaultDeps.isRouterDown }),
    );
    expect(coldDownView.list.find((e) => e.profileId === "cliproxy:a1")?.routerAccount).toMatchObject({
      prefix: "a1",
      routerLabel: "CLIProxyAPI",
      routerDown: true,
    });

    // Clears once the router connection recovers.
    markRouterConnectionHealthy("cliproxy:default");
    const recoveredView = await readHarnessPoolView(
      "claude",
      deps({ store: routerStore, isRouterDown: defaultDeps.isRouterDown }),
    );
    expect(recoveredView.list.find((e) => e.profileId === "cliproxy:a1")?.routerAccount?.routerDown).toBeUndefined();
  });

  it("auto-joins an unstored Codex router subscription identically in view.ts and usableListedAccounts", async () => {
    setRouterManagementView("cliproxy", {
      observedAt: NOW,
      accounts: [
        {
          ref: "r-codex",
          prefix: "a6",
          type: "codex",
          signIn: true,
          label: "SENT",
          plan: "plus",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [{ id: "gpt-6.2-sol" }],
        },
      ],
    });
    const codexStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "tok-codex", // secret-scan-ok: test fixture
            refresh: "r",
            expires: NOW + HOUR,
            metadata: { displayName: "SENT" },
          },
          "cliproxy:default": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { displayName: "CLIProxyAPI" },
          },
          "cliproxy:a6": {
            type: "api_key",
            provider: "cliproxy",
            key: "k-router", // secret-scan-ok: test fixture
            metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a6", displayName: "SENT" },
          },
        },
        ownerBilling: {
          "cliproxy:default": { default: { mode: "flat_rate", setAt: NOW - HOUR } },
        },
      }) as unknown as AuthProfileStore;
    const codexRule: RoutingRule = {
      id: "harness-codex",
      when: [{ provider: "scope", value: "harness:codex" }],
      use: { models: ["openai-codex/gpt-6.2-sol"] },
      onLimit: "fallover",
    };
    record = { accounts: [{ profileId: "openai-codex:default" }] };
    const readList = (harness: string, s: AuthProfileStore) =>
      harnessPoolList({
        harness,
        record,
        store: s,
        familyHarnessesOf: (p) => (p === "openai-codex" ? ["codex"] : []),
      });

    const view = await readHarnessPoolView("codex", deps({ store: codexStore, findRule: () => codexRule, readList }));
    expect(view.list.map((e) => e.profileId)).toEqual(["openai-codex:default", "cliproxy:a6"]);
    expect(view.list.find((e) => e.profileId === "cliproxy:a6")).toMatchObject({
      served: true,
      family: true,
      routerAccount: { prefix: "a6", type: "codex", plan: "plus", routerLabel: "CLIProxyAPI" },
    });
    expect(view.addable.some((e) => e.profileId === "cliproxy:a6")).toBe(false);
    expect(usableListedAccounts(readList("codex", codexStore()), "openai-codex", codexStore())).toEqual([
      "openai-codex:default",
      "cliproxy:a6",
    ]);

    // When a6 reports zero models, view.ts and usableListedAccounts both agree it cannot serve.
    setRouterManagementView("cliproxy", {
      observedAt: NOW,
      accounts: [
        {
          ref: "r-codex",
          prefix: "a6",
          type: "codex",
          signIn: true,
          label: "SENT",
          plan: "plus",
          disabled: false,
          unavailable: false,
          requiresSignIn: false,
          quotaBlocked: false,
          cooldowns: [],
          models: [],
        },
      ],
    });
    const emptyView = await readHarnessPoolView(
      "codex",
      deps({ store: codexStore, findRule: () => codexRule, readList }),
    );
    expect(emptyView.list.find((e) => e.profileId === "cliproxy:a6")).toMatchObject({
      served: false,
      routerAccount: { prefix: "a6", notServing: true },
    });
    expect(usableListedAccounts(readList("codex", codexStore()), "openai-codex", codexStore())).toEqual([
      "openai-codex:default",
    ]);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  closeProvidersStore,
  setProviderEnabled,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import type { RoutingRule } from "../../config/types.model-routing.js";
import { harnessPoolList, type HarnessPoolRecord } from "./list.js";
import { DEFAULT_MACHINE_QUOTA_HOLD_PERCENT } from "./machine-quota-store.js";
import {
  recordMachineQuotaExhausted,
  recordMachineQuotaRenewed,
  resetMachineFreshnessForTests,
} from "./machine-sessions.js";
import { forgetStickyAccountsForTests, rememberStickyAccount } from "./sticky.js";
import { readHarnessPoolView, type HarnessPoolViewDeps } from "./view.js";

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
  resetMachineFreshnessForTests();
  record = undefined;
});

describe("a harness's pool as the Admin Harnesses page reads it", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "gives the rule as stored, its option at a limit, and the accounts of its models' provider with where each stands",
    async () => {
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
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lists the harness's own sessions, newest first, with the account its key is on and the wait it records",
    async () => {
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
    },
  );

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

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "shows no account a session's key was on once that account left the pool, and still shows the rest",
    async () => {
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
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lists an account used only when picked as that, and keeps it out of the pool it walks",
    async () => {
      record = { accounts: [{ profileId: "anthropic-b" }, { profileId: "anthropic-a" }] };
      const kept = (): AuthProfileStore => ({ ...store(), accountPlace: { "anthropic-b": "not_routable" } });

      const view = await readHarnessPoolView("claude", deps({ store: kept }));

      expect(view.list.find((entry) => entry.profileId === "anthropic-b")?.state).toBe("only-when-picked");
      expect(view.pools[0]?.accounts.map((account) => account.profileId)).toEqual(["anthropic-a"]);
    },
  );

  it("lists one that cannot serve as switched off, though it is used only when picked", async () => {
    record = { accounts: [{ profileId: "anthropic-b" }, { profileId: "anthropic-a" }] };
    const off = (): AuthProfileStore => ({
      ...store(),
      accountPlace: { "anthropic-b": "not_routable" },
      operatorDisabled: { "anthropic-b": { setAt: NOW - HOUR } },
    });

    const view = await readHarnessPoolView("claude", deps({ store: off }));

    expect(view.list.find((entry) => entry.profileId === "anthropic-b")?.state).toBe("parked");
  });

  it("shows an account used only when picked beside the pool's ready ones, as that", async () => {
    const other = { ...store().profiles["anthropic-b"] } as AuthProfileStore["profiles"][string];
    const three = (): AuthProfileStore => ({
      ...store(),
      profiles: { ...store().profiles, "anthropic-c": other },
      accountPlace: { "anthropic-b": "not_routable" },
    });

    const view = await readHarnessPoolView(
      "claude",
      deps({ store: three, readRecord: () => ({ accounts: [], poolId: "default" }) }),
    );

    const states = Object.fromEntries((view.readyAccounts ?? []).map((account) => [account.profileId, account.state]));
    expect(states).toMatchObject({ "anthropic-b": "only-when-picked", "anthropic-c": "ready" });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "gives the harness's own list in its order with where each stands, and what could be added with how it bills",
    async () => {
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
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "walks no account someone took out of the list",
    async () => {
      record = { accounts: [], out: ["anthropic-a"] };

      const view = await readHarnessPoolView("claude", deps());

      expect(view.pools[0]?.accounts.map((account) => account.profileId)).toEqual(["anthropic-b"]);
      expect(view.addable.map((account) => account.profileId)).toEqual(["anthropic-a"]);
    },
  );

  it("reports Mode 1 transportMode, bound poolId/poolName, routingProfile, and readyAccounts preview for endpoint-routed harnesses", async () => {
    const view = await readHarnessPoolView(
      "claude",
      deps({ readRecord: () => ({ accounts: [], poolId: "default", routingProfile: "fast-claude" }) }),
    );

    expect(view.transportMode).toBe("endpoint-routed");
    expect(view.poolId).toBe("default");
    expect(view.poolName).toBe("Default Pool");
    expect(view.routingProfile).toBe("fast-claude");
    expect(view.readyAccounts?.some((a) => a.profileId === "anthropic-b" && a.state === "ready")).toBe(true);
    expect(view.machines).toBeUndefined();
  });

  it("reports Mode 2 transportMode, paired machines, quotaState, defaultMachineId, and staleSessions for Antigravity", async () => {
    recordMachineQuotaExhausted({ nodeId: "node-pc", until: NOW + HOUR, now: NOW - 30_000 });
    recordMachineQuotaRenewed({ nodeId: "node-pc", now: NOW - 10_000 });

    const agyStore = (): AuthProfileStore => ({
      version: 1,
      profiles: {
        "google-antigravity:node-pc": {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-pc",
          status: "signed-in",
          statusAt: NOW - 10_000,
          metadata: { computerName: "Workstation" },
        },
      },
    });
    const agySessions = [
      {
        sessionKey: "agent:agy:acp:old",
        entry: { sessionId: "s-old", updatedAt: NOW - 60_000, execNode: "node-pc" } as SessionEntry,
        acp: {
          backend: "arc-harness",
          agent: "antigravity",
          runtimeSessionName: "s-old",
          mode: "persistent",
          state: "idle",
          lastActivityAt: NOW - 60_000,
        } as SessionAcpMeta,
      },
      {
        sessionKey: "agent:agy:acp:fresh",
        entry: { sessionId: "s-fresh", updatedAt: NOW - 2_000, execNode: "node-pc" } as SessionEntry,
        acp: {
          backend: "arc-harness",
          agent: "antigravity",
          runtimeSessionName: "s-fresh",
          mode: "persistent",
          state: "idle",
          lastActivityAt: NOW - 2_000,
        } as SessionAcpMeta,
      },
    ];
    const view = await readHarnessPoolView(
      "antigravity",
      deps({
        store: agyStore,
        sessions: async () => agySessions,
        readRecord: () => ({ accounts: [], defaultMachineId: "node-pc" }),
        nodes: async () => [
          {
            nodeId: "node-pc",
            displayName: "Workstation",
            paired: true,
            connected: true,
            commands: ["shell.run"],
            caps: [],
          },
        ],
      }),
    );

    expect(view.transportMode).toBe("machine-signed-in");
    expect(view.defaultMachineId).toBe("node-pc");
    expect(view.quotaHold).toEqual({ thresholdPercent: 3, defaultPercent: 3 });
    expect(view.machines).toEqual([
      {
        nodeId: "node-pc",
        name: "Workstation",
        displayName: "Workstation",
        online: true,
        signedIn: true,
        quotaState: "ready",
        quota: {
          status: "not_reported",
          reason: "not_read_yet",
          groups: [],
        },
        // Both are idle: the fresh one is no longer stale, but nothing runs it, so it is not active either.
        activeSessions: 0,
        staleSessions: 1,
      },
    ]);
  });

  it("says when the operator chose the quota hold, beside the default the page offers to go back to", async () => {
    const hold = async (record: HarnessPoolRecord) =>
      (await readHarnessPoolView("antigravity", deps({ sessions: async () => [], readRecord: () => record })))
        .quotaHold;
    expect(await hold({ accounts: [], quotaHoldPercent: 0 })).toEqual({
      thresholdPercent: 0,
      defaultPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
      chosen: true,
    });
    expect(await hold({ accounts: [] })).toEqual({
      thresholdPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
      defaultPercent: DEFAULT_MACHINE_QUOTA_HOLD_PERCENT,
    });
  });

  it("never marks a router copy served in a harness on a computer's own sign-in (Use in Arc 03 row 12)", async () => {
    const agyStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          "google-antigravity:via:cliproxy:a2": {
            type: "api_key",
            provider: "google-antigravity",
            key: "fixture-router-key", // secret-scan-ok: a test fixture
            accountKind: "subscription",
            servedModels: ["gemini-3-flash"],
            servedKinds: ["chat"],
            via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "ref-a2" },
          },
          "google-antigravity:node-pc": {
            type: "machine",
            provider: "google-antigravity",
            nodeId: "node-pc",
            status: "signed-in",
          },
        },
        order: { "google-antigravity": ["google-antigravity:via:cliproxy:a2", "google-antigravity:node-pc"] },
      }) as unknown as AuthProfileStore;
    const view = await readHarnessPoolView(
      "antigravity",
      deps({
        store: agyStore,
        sessions: async () => [],
        readList: (harness, s) =>
          harnessPoolList({
            harness,
            record,
            store: s,
            familyHarnessesOf: (p) => (p === "google-antigravity" ? ["antigravity"] : []),
          }),
      }),
    );

    expect(view.list.map((entry) => entry.profileId)).toEqual(["google-antigravity:node-pc"]);
    expect(view.addable.find((entry) => entry.profileId === "google-antigravity:via:cliproxy:a2")?.served).not.toBe(
      true,
    );
  });

  it("reads each computer's sign-in state as its Accounts row does, not as signed out (Use in Arc 03 row 12)", async () => {
    const machine = (nodeId: string, status: string) => ({
      type: "machine",
      provider: "google-antigravity",
      nodeId,
      status,
      statusAt: NOW - 10_000,
    });
    const agyStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          "google-antigravity:node-pc": machine("node-pc", "signed-in"),
          "google-antigravity:node-dev": machine("node-dev", "signed-in"),
          "google-antigravity:node-old": machine("node-old", "expired"),
          "google-antigravity:node-off": machine("node-off", "signed-in"),
        },
        usageStats: { "google-antigravity:node-dev": { usageCooldownUntil: NOW + HOUR } },
        operatorDisabled: { "google-antigravity:node-off": { setAt: NOW - HOUR } },
      }) as unknown as AuthProfileStore;
    const view = await readHarnessPoolView(
      "antigravity",
      deps({
        store: agyStore,
        sessions: async () => [],
        readList: (harness, s) =>
          harnessPoolList({
            harness,
            record,
            store: s,
            familyHarnessesOf: (p) => (p === "google-antigravity" ? ["antigravity"] : []),
          }),
      }),
    );

    const byId = new Map(view.list.map((entry) => [entry.profileId, entry]));
    expect(byId.get("google-antigravity:node-pc")).toMatchObject({ state: "ready", served: true });
    expect(byId.get("google-antigravity:node-dev")).toMatchObject({ state: "cooling", restingUntil: NOW + HOUR });
    expect(byId.get("google-antigravity:node-old")?.state).toBe("signed-out");
    expect(byId.get("google-antigravity:node-off")?.state).toBe("parked");
  });

  it("skips auto-migration and omits Default Pool when readRecordStrict reports malformed or unavailable (Fable P2)", async () => {
    for (const status of ["malformed", "unavailable"] as const) {
      const view = await readHarnessPoolView(
        "claude",
        deps({
          readRecordStrict: () => ({ status, error: `store ${status}` }),
        }),
      );
      expect(view.poolId).toBeUndefined();
      expect(view.poolName).toBeUndefined();
      expect(view.readyAccounts).toEqual([]);
    }
  });

  it("exposes virtual viaRef and enforces fail-closed persisted plans and fresh display.plan precedence in readyAccounts", async () => {
    const virtualStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          "anthropic:via:cliproxy:a1": {
            type: "api_key",
            provider: "anthropic",
            key: "inert-router-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-5"],
            servedKinds: ["chat"],
            metadata: { displayName: "D1" },
            display: { status: "active" },
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "ref-a1",
              label: "CLIProxyAPI",
            },
          },
          "anthropic:via:cliproxy:a2": {
            type: "api_key",
            provider: "anthropic",
            key: "inert-router-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-5"],
            servedKinds: ["chat"],
            metadata: { displayName: "Legacy" },
            display: { status: "active" },
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a2",
              ref: "ref-a2",
              label: "CLIProxyAPI",
            },
          },
          "anthropic:via:cliproxy:a3": {
            type: "api_key",
            provider: "anthropic",
            key: "inert-router-key", // secret-scan-ok: test fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-5"],
            servedKinds: ["chat"],
            metadata: { displayName: "Downgraded" },
            display: { plan: "free", status: "active" },
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a3",
              ref: "ref-a3",
              label: "CLIProxyAPI",
            },
          },
        },
        accounts: {
          "anthropic:via:cliproxy:a1": {
            provider: "anthropic",
            profileSource: "oauth",
            planLabel: "Claude Max 20x",
            fetchedAt: NOW,
            details: { viaRef: "ref-a1" },
          },
          // Missing details.viaRef -> must fail closed (P1-2).
          "anthropic:via:cliproxy:a2": {
            provider: "anthropic",
            profileSource: "oauth",
            planLabel: "Claude Max 20x",
            fetchedAt: NOW,
          },
          // Fresh display.plan ("free") must beat stale persisted "Claude Max 20x" (P1-3).
          "anthropic:via:cliproxy:a3": {
            provider: "anthropic",
            profileSource: "oauth",
            planLabel: "Claude Max 20x",
            fetchedAt: NOW,
            details: { viaRef: "ref-a3" },
          },
        },
      }) as unknown as AuthProfileStore;

    const view = await readHarnessPoolView(
      "claude",
      deps({
        store: virtualStore,
        readRecord: () => ({ accounts: [], poolId: "default" }),
      }),
    );

    const byId = new Map((view.readyAccounts ?? []).map((a) => [a.profileId, a]));
    expect(byId.get("anthropic:via:cliproxy:a1")).toMatchObject({
      via: "cliproxy",
      viaLabel: "CLIProxyAPI",
      viaRef: "ref-a1",
      planLabel: "Claude Max 20x",
    });
    expect(byId.get("anthropic:via:cliproxy:a2")?.planLabel).toBeUndefined();
    expect(byId.get("anthropic:via:cliproxy:a3")?.planLabel).toBe("Claude Free");
  });

  it("marks accounts of switched-off providers and routers across all pool providers and restores ready when turned back on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-view-provider-off-"));
    setProvidersDbPathForTests(join(dir, "providers.db"));
    try {
      const mixedStore = (): AuthProfileStore =>
        ({
          version: 1,
          profiles: {
            "openai-codex:work": {
              type: "oauth",
              provider: "openai-codex",
              access: "tok-codex",
              refresh: "r",
              expires: NOW + HOUR,
              metadata: { displayName: "Work ChatGPT" },
            },
            "anthropic:work": {
              type: "oauth",
              provider: "anthropic",
              access: "tok-anthropic",
              refresh: "r",
              expires: NOW + HOUR,
              metadata: { displayName: "Work Claude" },
            },
            "anthropic:via:cliproxy:a1": {
              type: "api_key",
              provider: "anthropic",
              key: "inert-router-key",
              accountKind: "subscription",
              display: { status: "active" },
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "a1",
                ref: "ref-a1",
                label: "CLIProxyAPI",
              },
            },
            "cliproxy:default": {
              type: "api_key",
              provider: "cliproxy",
              key: "inert-conn-key",
            },
          },
          order: {
            "openai-codex": ["openai-codex:work"],
            anthropic: ["anthropic:work", "anthropic:via:cliproxy:a1"],
          },
        }) as unknown as AuthProfileStore;

      // Switch off ChatGPT (Codex's own provider) and CLIProxyAPI (a router holding a pool member).
      upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: false, discovery: false }, "operator");
      upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");

      const offView = await readHarnessPoolView(
        "codex",
        deps({ store: mixedStore, readRecord: () => ({ accounts: [], poolId: "default" }) }),
      );
      const offById = new Map((offView.readyAccounts ?? []).map((a) => [a.profileId, a]));
      expect(offView.poolHasOwnAccounts).toBe(true);
      expect(offById.get("openai-codex:work")).toMatchObject({
        state: "provider-switched-off",
        switchedOffProvider: "openai-codex",
        phrase: "in_your_plan",
        served: true,
      });
      expect(offById.get("anthropic:work")).toMatchObject({ state: "ready", phrase: "in_your_plan", served: false });
      expect(offById.get("anthropic:via:cliproxy:a1")).toMatchObject({
        state: "provider-switched-off",
        switchedOffProvider: "cliproxy",
        served: false,
      });

      // Switch ChatGPT back on and switch off Anthropic (not Codex's own provider): view counts all pool providers.
      setProviderEnabled("openai-codex", true, "operator");
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
      const mixedView = await readHarnessPoolView(
        "codex",
        deps({ store: mixedStore, readRecord: () => ({ accounts: [], poolId: "default" }) }),
      );
      const mixedById = new Map((mixedView.readyAccounts ?? []).map((a) => [a.profileId, a]));
      expect(mixedById.get("openai-codex:work")).toMatchObject({ state: "ready", served: true });
      expect(mixedById.get("anthropic:work")).toMatchObject({
        state: "provider-switched-off",
        switchedOffProvider: "anthropic",
        served: false,
      });

      // Own account cooling beside another provider's ready account: resting row carries restingUntil + served: true
      // and poolHasOwnAccounts stays true so the UI reads it as cooling and does not count or name the other provider.
      setProviderEnabled("anthropic", true, "operator");
      const coolingOwnStore = (): AuthProfileStore => ({
        ...mixedStore(),
        usageStats: { "openai-codex:work": { usageCooldownUntil: NOW + HOUR, usageCooldownReason: "5h-limit" } },
      });
      const coolingOwnView = await readHarnessPoolView(
        "codex",
        deps({ store: coolingOwnStore, readRecord: () => ({ accounts: [], poolId: "default" }) }),
      );
      expect(coolingOwnView.poolHasOwnAccounts).toBe(true);
      expect(coolingOwnView.readyAccounts?.find((a) => a.profileId === "openai-codex:work")).toMatchObject({
        state: "cooling",
        restingUntil: NOW + HOUR,
        reason: "5h-limit",
        served: true,
      });
      expect(coolingOwnView.readyAccounts?.find((a) => a.profileId === "anthropic:work")).toMatchObject({
        state: "ready",
        served: false,
      });

      // Harness with no account of its own provider in the pool: poolHasOwnAccounts is falsy (counts every row as today).
      const noOwnStore = (): AuthProfileStore =>
        ({
          version: 1,
          profiles: { "anthropic:work": mixedStore().profiles["anthropic:work"] },
        }) as unknown as AuthProfileStore;
      const noOwnView = await readHarnessPoolView(
        "codex",
        deps({ store: noOwnStore, readRecord: () => ({ accounts: [], poolId: "default" }) }),
      );
      expect(noOwnView.poolHasOwnAccounts).toBeFalsy();
      expect(noOwnView.readyAccounts?.find((a) => a.profileId === "anthropic:work")).toMatchObject({
        state: "ready",
        served: false,
      });
    } finally {
      closeProvidersStore();
      setProvidersDbPathForTests(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks a billing key that waits for the operator as needs-ok, and lists a resting plan with when it is back", async () => {
    const mixedStore = (): AuthProfileStore =>
      ({
        version: 1,
        profiles: {
          "anthropic:work": oauth("Work Claude"),
          "anthropic:api": { type: "api_key", provider: "anthropic", key: "inert-anthropic-key" },
          "anthropic:waiting": { type: "api_key", provider: "anthropic", key: "inert-waiting-key" },
        },
        accountPlace: { "anthropic:api": "routable" },
        usageStats: { "anthropic:work": { usageCooldownUntil: NOW + 3 * HOUR, usageCooldownReason: "5h-limit" } },
      }) as unknown as AuthProfileStore;
    const view = await readHarnessPoolView(
      "claude",
      deps({ store: mixedStore, readRecord: () => ({ accounts: [], poolId: "default" }) }),
    );
    const byId = new Map((view.readyAccounts ?? []).map((a) => [a.profileId, a]));
    expect(byId.get("anthropic:work")).toMatchObject({
      state: "cooling",
      restingUntil: NOW + 3 * HOUR,
      reason: "5h-limit",
      phrase: "in_your_plan",
      served: true,
    });
    expect(byId.get("anthropic:api")).toMatchObject({ state: "ready", phrase: "pay_per_use", canBill: true });
    expect(byId.get("anthropic:waiting")).toMatchObject({ state: "needs-ok", phrase: "pay_per_use", canBill: true });
  });
});

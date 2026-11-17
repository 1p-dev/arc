import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";
import type { RoutingRule } from "../../config/types.model-routing.js";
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
    ...over,
  };
}

afterEach(() => {
  forgetStickyAccountsForTests();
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
});

import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { credentialIdentity } from "./credential-identity.js";
import { harnessPoolList, parseHarnessPoolRecord, usableListedAccounts, type HarnessPoolRecord } from "./list.js";

// A harness's own list of accounts (Frank, 2026-11-17): its family's plan accounts join by themselves, a later sign-in
// too, and its keys that bill while they are on for chat; nothing else is in it until someone adds it; the list's order
// is the try order. The family is the provider plugin's word, doubled here as Anthropic's and the ChatGPT sign-in's.

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const signIn = (provider: string, name: string) => ({
  type: "oauth",
  provider,
  access: `tok-${name}`,
  refresh: "r",
  expires: NOW + HOUR,
});
const key = (provider: string) => ({ type: "api_key", provider, key: "sk-test" }); // secret-scan-ok: a test fixture

const machine = (nodeId: string) => ({ type: "machine", provider: "google-antigravity", nodeId, status: "signed-in" });
const routerCopy = (prefix: string) => ({
  type: "api_key",
  provider: "google-antigravity",
  key: "fixture-router-key", // secret-scan-ok: a test fixture
  accountKind: "subscription",
  servedModels: ["gemini-3-flash"],
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

function store(profiles: Record<string, unknown>, extra: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return { version: 1, profiles, ...extra } as unknown as AuthProfileStore;
}

const family = (provider: string) =>
  provider === "anthropic" ? ["claude"] : provider === "openai-codex" ? ["codex"] : [];

function list(harness: string, s: AuthProfileStore, record?: HarnessPoolRecord) {
  return harnessPoolList({ harness, record, store: s, familyHarnessesOf: family });
}

const ids = (accounts: Array<{ profileId: string }>) => accounts.map((account) => account.profileId);

describe("a harness's list of accounts", () => {
  it("holds its own family's plan accounts by themselves, in the provider's order, and no one else's", () => {
    const s = store(
      {
        "anthropic:home": signIn("anthropic", "home"),
        "anthropic:work": signIn("anthropic", "work"),
        "anthropic:key": key("anthropic"),
        "openai-codex:chatgpt": signIn("openai-codex", "chatgpt"),
        "openai:key": key("openai"),
      },
      { order: { anthropic: ["anthropic:work", "anthropic:home"] } },
    );

    expect(ids(list("claude", s))).toEqual(["anthropic:work", "anthropic:home"]);
    expect(list("claude", s).every((account) => account.family && !account.canBill)).toBe(true);
    expect(ids(list("codex", s))).toEqual(["openai-codex:chatgpt"]);
    // A harness no provider names as its family's has nothing in it until someone adds it.
    expect(list("gemini", s)).toEqual([]);
  });

  it("takes in a sign-in made later, ahead of the first account that can bill, and keeps out one someone took out", () => {
    const s = store({
      "anthropic:work": signIn("anthropic", "work"),
      "anthropic:new": signIn("anthropic", "new"),
      "openai:key": key("openai"),
    });
    const record: HarnessPoolRecord = {
      accounts: [
        { profileId: "anthropic:work" },
        { profileId: "openai:key", yes: { at: NOW, via: "page", phrase: "pay_per_use" } },
      ],
    };

    expect(ids(list("claude", s, record))).toEqual(["anthropic:work", "anthropic:new", "openai:key"]);
    expect(ids(list("claude", s, { ...record, out: ["anthropic:new"] }))).toEqual(["anthropic:work", "openai:key"]);
  });

  it("never takes in by itself a sign-in of another pool or project, and marks only real joiners as joined (D-1214)", () => {
    // Local's G1 sign-ins (a2, a9) sit in Local's own pool, 1p's in Claude Code's.
    const s = store({
      "anthropic:a1": signIn("anthropic", "a1"),
      "anthropic:a2": signIn("anthropic", "a2"),
      "anthropic:a9": signIn("anthropic", "a9"),
    });
    const local = new Set(["anthropic:a2", "anthropic:a9"]);
    const read = (record?: HarnessPoolRecord) =>
      harnessPoolList({
        harness: "claude",
        record,
        store: s,
        familyHarnessesOf: family,
        belongsElsewhere: (profileId) => local.has(profileId),
      });

    expect(ids(read())).toEqual(["anthropic:a1"]);
    expect(read()[0]).toMatchObject({ family: true, joined: true });
    // A stored entry is the list's own: listed, a plan account of the family, and not one that joined by itself.
    const stored = read({ accounts: [{ profileId: "anthropic:a1" }] });
    expect(stored).toEqual([expect.objectContaining({ profileId: "anthropic:a1", family: true })]);
    expect(stored[0]?.joined).toBeUndefined();
    // Without the reader every family sign-in joins, as before pools.
    expect(ids(list("claude", s))).toEqual(["anthropic:a1", "anthropic:a2", "anthropic:a9"]);
  });

  it("lists only a computer's own sign-ins for a harness on one, never a router copy of its provider (Use in Arc 03 row 12)", () => {
    // The router copy a2 is first in the store's order, then the two computers' sign-ins.
    const s = store(
      {
        "google-antigravity:via:cliproxy:a2": routerCopy("a2"),
        "google-antigravity:node-pc": machine("node-pc"),
        "google-antigravity:node-dev": machine("node-dev"),
      },
      {
        order: {
          "google-antigravity": [
            "google-antigravity:via:cliproxy:a2",
            "google-antigravity:node-pc",
            "google-antigravity:node-dev",
          ],
        },
      },
    );
    const agyFamily = (provider: string) => (provider === "google-antigravity" ? ["antigravity"] : []);
    const read = (record?: HarnessPoolRecord) =>
      harnessPoolList({ harness: "antigravity", record, store: s, familyHarnessesOf: agyFamily });

    expect(ids(read())).toEqual(["google-antigravity:node-pc", "google-antigravity:node-dev"]);
    // A stored entry naming the router copy is dropped too: agy can never use it.
    expect(ids(read({ accounts: [{ profileId: "google-antigravity:via:cliproxy:a2" }] }))).toEqual([
      "google-antigravity:node-pc",
      "google-antigravity:node-dev",
    ]);
  });

  it("keeps a stored list's order, and leaves out an account that is gone", () => {
    const s = store({ "anthropic:a": signIn("anthropic", "a"), "anthropic:b": signIn("anthropic", "b") });
    const record = {
      accounts: [{ profileId: "anthropic:b" }, { profileId: "anthropic:gone" }, { profileId: "anthropic:a" }],
    };

    expect(ids(list("claude", s, record))).toEqual(["anthropic:b", "anthropic:a"]);
  });

  it("takes in the family's key that bills while it is on for chat, behind the plans, until someone takes it out", () => {
    const profiles = {
      "anthropic:key": key("anthropic"),
      "anthropic:work": signIn("anthropic", "work"),
      "openai:key": key("openai"),
    };
    const on = store(profiles, { accountPlace: { "anthropic:key": "routable", "openai:key": "routable" } });
    expect(ids(list("claude", on))).toEqual(["anthropic:work", "anthropic:key"]);
    expect(list("claude", on)[1]).toMatchObject({ canBill: true, joined: true });
    expect(list("claude", on)[1]?.needsOk).toBeUndefined();
    // Another maker's key stays out, on for chat or not.
    expect(ids(list("gemini", on))).toEqual([]);
    expect(ids(list("claude", on, { accounts: [], out: ["anthropic:key"] }))).toEqual(["anthropic:work"]);
    // The order set on Accounts decides, a key first included.
    const ordered = { ...on, order: { anthropic: ["anthropic:key", "anthropic:work"] } };
    expect(ids(list("claude", ordered))).toEqual(["anthropic:key", "anthropic:work"]);
    // Beside an order someone set in the list, it comes last.
    const own = { accounts: [{ profileId: "openai:key" }, { profileId: "anthropic:work" }] };
    expect(ids(list("claude", on, own))).toEqual(["openai:key", "anthropic:work", "anthropic:key"]);
    const step = { accountKindPlaces: { "anthropic:key": { places: {}, stepOpenAt: NOW } } };
    for (const off of [store(profiles), store(profiles, { accountPlace: { "anthropic:key": "not_routable" } })]) {
      expect(ids(list("claude", off))).toEqual(["anthropic:work"]);
    }
    expect(ids(list("claude", { ...on, ...step }))).toEqual(["anthropic:work"]);
  });

  it.each(["flat_rate", "free"] as const)(
    "takes in the family's key only while it is on for chat, also one its owner set to %s",
    (mode) => {
      const id = "anthropic:via:cliproxy:k1";
      const copy = { ...routerCopy("k1"), provider: "anthropic", accountKind: "api", servedModels: ["claude-x"] };
      const setting = { default: { mode, by: "operator" as const, at: "2026-12-01T00:00:00.000Z" } };
      const placed = (place?: "routable" | "not_routable") =>
        store(
          { [id]: copy },
          { accountYesSince: 1, ownerBilling: { [id]: setting }, ...(place ? { accountPlace: { [id]: place } } : {}) },
        );
      expect(ids(list("claude", placed("routable")))).toEqual([id]);
      expect(ids(list("claude", placed("not_routable")))).toEqual([]);
      expect(ids(list("claude", placed()))).toEqual([]);
    },
  );

  it("uses a listed account that bills with no yes of its own while it is on for chat", () => {
    const s = store({ "openai:key": key("openai") }, { accountPlace: { "openai:key": "routable" } });
    const record = { accounts: [{ profileId: "openai:key" }] };
    expect(usableListedAccounts(list("claude", s, record), "openai", s)).toEqual(["openai:key"]);
    const off = { ...s, accountPlace: { "openai:key": "not_routable" as const } };
    expect(usableListedAccounts(list("claude", off, record), "openai", off)).toEqual([]);
  });

  it("never uses an account that bills and is not on for chat without a yes that holds for how it bills now", () => {
    const s = store({ "anthropic:key": key("anthropic"), "anthropic:work": signIn("anthropic", "work") });
    const withYes = list("claude", s, {
      accounts: [
        {
          profileId: "anthropic:key",
          // The yes names the key it was given for, as an add records it.
          yes: { at: NOW, via: "card", phrase: "pay_per_use", fingerprint: credentialIdentity(s, "anthropic:key") },
        },
      ],
    });
    const noYes = list("claude", s, { accounts: [{ profileId: "anthropic:key" }] });
    const otherBilling = list("claude", s, {
      accounts: [{ profileId: "anthropic:key", yes: { at: NOW, via: "card", phrase: "plan_can_cost_extra" } }],
    });

    expect(usableListedAccounts(withYes, "anthropic")).toEqual(["anthropic:work", "anthropic:key"]);
    expect(noYes.find((account) => account.profileId === "anthropic:key")?.needsOk).toBe(true);
    expect(usableListedAccounts(noYes, "anthropic")).toEqual(["anthropic:work"]);
    expect(usableListedAccounts(otherBilling, "anthropic")).toEqual(["anthropic:work"]);
  });

  it("reads a stored list leniently: an entry that is not one goes, the rest stay", () => {
    expect(
      parseHarnessPoolRecord({
        accounts: [
          { profileId: "a" },
          { profileId: "" },
          "b",
          { profileId: "a" },
          { profileId: "c", yes: { at: "x" } },
          {
            profileId: "d",
            yes: { at: NOW, via: "page", phrase: "in_your_plan", otherProject: "Beta" },
          },
        ],
        out: ["d", 3, "d"],
      }),
    ).toEqual({
      accounts: [
        { profileId: "a" },
        { profileId: "c" },
        { profileId: "d", yes: { at: NOW, via: "page", phrase: "in_your_plan", otherProject: "Beta" } },
      ],
      out: ["d"],
    });
    expect(parseHarnessPoolRecord(undefined)).toBeUndefined();
  });

  it("asks again for another key connected under the same id: the yes was for the key it was given to", () => {
    const vaultKey = (id: string) => ({
      type: "api_key",
      provider: "openai",
      keyRef: { source: "vault", provider: "player-one", id },
    });
    const given = store({ "openai:default": vaultKey("item-1") });
    const [account] = list("claude", given, { accounts: [{ profileId: "openai:default" }] });
    const yes = { at: NOW, via: "card" as const, phrase: "pay_per_use" as const, fingerprint: account?.fingerprint };
    const record = { accounts: [{ profileId: "openai:default", yes }] };

    expect(account?.fingerprint).toMatch(/^ref:[0-9a-f]{16}$/);
    expect(usableListedAccounts(list("claude", given, record), "openai")).toEqual(["openai:default"]);
    // Removed and connected again: a new Vault item under the old id.
    const again = store({ "openai:default": vaultKey("item-2") });
    expect(list("claude", again, record)[0]?.needsOk).toBe(true);
    expect(usableListedAccounts(list("claude", again, record), "openai")).toEqual([]);
  });
});

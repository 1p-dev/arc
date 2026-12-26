import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { credentialIdentity } from "./credential-identity.js";
import { editHarnessPool, type HarnessPoolEdit, type HarnessPoolEditDeps, type HarnessPoolYesSource } from "./edits.js";
import type { HarnessPoolRecord } from "./list.js";
import { applyHarnessOrderRequest, applyHarnessPoolRequest } from "./request.js";

// Editing a harness's list: add, take out, set the order, each storing the list's own entries in the order it then reads
// (never an account that joined by itself and was only carried along). An account that can bill goes in only with the
// operator's yes (their add on the page, or their Allow on the card), kept beside it.
// The routing store is a map here; the list's own rules are the real ones.

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const NOW = 1_800_000_000_000;
const signIn = (name: string) => ({
  type: "oauth",
  provider: "anthropic",
  access: `tok-${name}`,
  refresh: "r",
  expires: NOW + 3_600_000,
});
const key = (provider: string) => ({ type: "api_key", provider, key: "sk-test" }); // secret-scan-ok: a test fixture

function world(profiles: Record<string, unknown> = {}) {
  const records = new Map<string, HarnessPoolRecord>();
  const store = {
    version: 1,
    profiles: {
      "anthropic:work": signIn("work"),
      "anthropic:home": signIn("home"),
      "openai:key": key("openai"),
      ...profiles,
    },
    order: { anthropic: ["anthropic:work", "anthropic:home"] },
  } as unknown as AuthProfileStore;
  const deps: HarnessPoolEditDeps = {
    store: () => store,
    now: () => NOW,
    read: (harness) => records.get(harness),
    write: (harness, record) => records.set(harness, structuredClone(record)),
    familyHarnessesOf: (provider) => (provider === "anthropic" ? ["claude"] : []),
  };
  const edit = (change: HarnessPoolEdit, yes?: HarnessPoolYesSource) =>
    editHarnessPool({ harness: "claude", edit: change, ...(yes ? { yes } : {}), deps });
  const ids = (outcome: ReturnType<typeof edit>) =>
    outcome.ok ? outcome.list.map((account) => account.profileId) : outcome.code;
  return { records, store, deps, edit, ids };
}

describe("editing a harness's list", () => {
  it("adds an account that cannot bill where it is asked, and keeps the order seen", () => {
    const w = world();

    expect(w.ids(w.edit({ action: "add", profileId: "anthropic:home", position: 0 }))).toEqual([
      "anthropic:home",
      "anthropic:work",
    ]);
    // The account it adds is stored; the one that joined by itself and was only carried along is not.
    expect(w.records.get("claude")?.accounts.map((entry) => entry.profileId)).toEqual(["anthropic:home"]);
  });

  it("takes an account out and keeps it out, a plan account of the family included, until it is added again", () => {
    const w = world();

    expect(w.ids(w.edit({ action: "remove", profileId: "anthropic:work" }))).toEqual(["anthropic:home"]);
    expect(w.records.get("claude")?.out).toEqual(["anthropic:work"]);
    expect(w.ids(w.edit({ action: "add", profileId: "anthropic:work" }))).toEqual(["anthropic:home", "anthropic:work"]);
    expect(w.records.get("claude")?.out).toBeUndefined();
  });

  it("sets the order from the accounts named, the rest after in their order, and refuses one not in the list", () => {
    const w = world({ "anthropic:third": signIn("third") });

    expect(w.ids(w.edit({ action: "order", order: ["anthropic:third"] }))).toEqual([
      "anthropic:third",
      "anthropic:work",
      "anthropic:home",
    ]);
    expect(w.ids(w.edit({ action: "order", order: ["openai:key"] }))).toBe("invalid");
  });

  it("changes nothing, and writes nothing, for an edit that changes nothing", () => {
    const w = world();

    const outcome = w.edit({ action: "remove", profileId: "openai:key" });
    expect(outcome.ok && outcome.changed).toBe(false);
    expect(w.records.has("claude")).toBe(false);
  });

  it("refuses an account that can bill without the operator's yes, and keeps theirs with it when it comes", () => {
    const w = world();

    const refused = w.edit({ action: "add", profileId: "openai:key" });
    expect(refused).toMatchObject({ ok: false, code: "needs_yes", phrase: "pay_per_use" });
    expect(w.records.has("claude")).toBe(false);

    expect(w.ids(w.edit({ action: "add", profileId: "openai:key" }, { via: "page" }))).toEqual([
      "anthropic:work",
      "anthropic:home",
      "openai:key",
    ]);
    expect(w.records.get("claude")?.accounts.at(-1)).toEqual({
      profileId: "openai:key",
      yes: { at: NOW, via: "page", phrase: "pay_per_use", fingerprint: expect.stringMatching(/^key:/) },
    });
    // Moving it later needs no new yes: the one it has still holds.
    expect(w.ids(w.edit({ action: "add", profileId: "openai:key", position: 0 }))[0]).toBe("openai:key");
  });

  it("stores no account that joined by itself and was only carried along by an order (D-1214)", () => {
    const w = world({ "anthropic:third": signIn("third") });
    w.records.set("claude", { accounts: [{ profileId: "anthropic:work" }, { profileId: "anthropic:home" }] });

    const outcome = w.edit({ action: "order", order: ["anthropic:home"] });
    expect(outcome.ok && outcome.list.map((account) => [account.profileId, account.joined ?? false])).toEqual([
      ["anthropic:home", false],
      ["anthropic:work", false],
      ["anthropic:third", true],
    ]);
    expect(w.records.get("claude")?.accounts.map((entry) => entry.profileId)).toEqual([
      "anthropic:home",
      "anthropic:work",
    ]);
  });

  it("stores the joined accounts too when only that keeps the order set: a key placed ahead of them", () => {
    const w = world();
    expect(w.edit({ action: "add", profileId: "openai:key" }, { via: "page" }).ok).toBe(true);
    expect(w.records.get("claude")?.accounts.map((entry) => entry.profileId)).toEqual(["openai:key"]);

    expect(w.ids(w.edit({ action: "order", order: ["openai:key"] }))).toEqual([
      "openai:key",
      "anthropic:work",
      "anthropic:home",
    ]);
    expect(w.records.get("claude")?.accounts.map((entry) => entry.profileId)).toEqual([
      "openai:key",
      "anthropic:work",
      "anthropic:home",
    ]);
  });

  it("never lists, orders or stores an account of another pool by itself (D-1214)", () => {
    const w = world({ "anthropic:local": signIn("local") });
    const asked: Array<string | undefined> = [];
    w.deps.belongsElsewhere = (poolId) => {
      asked.push(poolId);
      return (profileId) => profileId === "anthropic:local";
    };
    w.records.set("claude", { accounts: [], poolId: "claude-code-pool" });

    expect(w.edit({ action: "order", order: ["anthropic:local"] })).toMatchObject({ ok: false, code: "invalid" });
    const outcome = w.edit({ action: "order", order: ["anthropic:home"] });
    expect(w.ids(outcome)).toEqual(["anthropic:home", "anthropic:work"]);
    expect(w.records.get("claude")?.accounts.map((entry) => entry.profileId)).toEqual(["anthropic:home"]);
    // Read against the pool the harness is bound to.
    expect(asked).toContain("claude-code-pool");
  });

  it("refuses an account that is not there", () => {
    expect(world().edit({ action: "add", profileId: "anthropic:nobody" })).toMatchObject({
      ok: false,
      code: "unknown_account",
    });
  });

  it("preserves poolId, routingProfile, and defaultMachineId across add, remove, and order edits (Fable P1)", () => {
    const w = world();
    w.records.set("claude", {
      accounts: [{ profileId: "anthropic:work" }, { profileId: "anthropic:home" }],
      reporting: "off",
      connectors: "on",
      poolId: "studio",
      routingProfile: "coding",
      defaultMachineId: "mac-studio",
    });

    expect(w.edit({ action: "order", order: ["anthropic:home", "anthropic:work"] }).ok).toBe(true);
    expect(w.records.get("claude")).toMatchObject({
      poolId: "studio",
      routingProfile: "coding",
      defaultMachineId: "mac-studio",
      reporting: "off",
      connectors: "on",
    });

    expect(w.edit({ action: "remove", profileId: "anthropic:work" }).ok).toBe(true);
    expect(w.records.get("claude")).toMatchObject({
      poolId: "studio",
      routingProfile: "coding",
      defaultMachineId: "mac-studio",
      out: ["anthropic:work"],
    });

    expect(w.edit({ action: "add", profileId: "anthropic:work", position: 0 }).ok).toBe(true);
    expect(w.records.get("claude")).toMatchObject({
      poolId: "studio",
      routingProfile: "coding",
      defaultMachineId: "mac-studio",
    });
  });

  it("keeps a quota hold the operator set, 0 (off) included, across add, remove and order, and adds none unset", () => {
    for (const quotaHoldPercent of [0, 12]) {
      const w = world();
      w.records.set("claude", {
        accounts: [{ profileId: "anthropic:work" }, { profileId: "anthropic:home" }],
        quotaHoldPercent,
        defaultMachineId: "node-pc",
      });

      expect(w.edit({ action: "order", order: ["anthropic:home"] }).ok).toBe(true);
      expect(w.records.get("claude")).toMatchObject({ quotaHoldPercent, defaultMachineId: "node-pc" });
      expect(w.edit({ action: "remove", profileId: "anthropic:work" }).ok).toBe(true);
      expect(w.records.get("claude")?.quotaHoldPercent).toBe(quotaHoldPercent);
      expect(w.edit({ action: "add", profileId: "anthropic:work" }).ok).toBe(true);
      expect(w.records.get("claude")?.quotaHoldPercent).toBe(quotaHoldPercent);
    }

    const unset = world();
    unset.records.set("claude", { accounts: [{ profileId: "anthropic:work" }, { profileId: "anthropic:home" }] });
    expect(unset.edit({ action: "order", order: ["anthropic:home"] }).ok).toBe(true);
    expect(unset.records.get("claude")).not.toHaveProperty("quotaHoldPercent");
  });

  it("keeps a computer's sign-in taken out when Arc has no account for it, through an edit of another", () => {
    const machine = (nodeId: string) => ({
      type: "machine",
      provider: "google-antigravity",
      nodeId,
      status: "signed-in",
    });
    const w = world({ "google-antigravity:node-1": machine("node-1") });
    w.records.set("antigravity", { accounts: [], out: ["google-antigravity:gone"] });
    editHarnessPool({
      harness: "antigravity",
      edit: { action: "remove", profileId: "google-antigravity:node-1" },
      deps: { ...w.deps, familyHarnessesOf: () => ["antigravity"] },
    });
    expect(w.records.get("antigravity")?.out).toEqual(["google-antigravity:gone", "google-antigravity:node-1"]);
  });

  it("throws and writes nothing when readStrict reports unavailable or malformed (Fable P1)", () => {
    const w = world();
    const writeSpy = vi.fn();
    for (const [status, fix] of [
      ["unavailable", "Try again in a moment"],
      ["malformed", "The operator can reset these settings on Admin, Harnesses"],
    ] as const) {
      expect(() =>
        editHarnessPool({
          harness: "claude",
          edit: { action: "remove", profileId: "anthropic:work" },
          deps: {
            ...w.deps,
            readStrict: () => ({ status, error: `db ${status}` }),
            write: writeSpy,
          },
        }),
      ).toThrow(new RegExp(`${status}.*${fix}`));
    }
    expect(writeSpy).not.toHaveBeenCalled();
  });
});

describe("the operator's Allow on a harness order's card", () => {
  /** The list with a key of the family's provider last, and the card for putting it first. */
  function asked() {
    const w = world({ "anthropic:key": key("anthropic") });
    expect(w.edit({ action: "add", profileId: "anthropic:key" }, { via: "page" }).ok).toBe(true);
    const refused = editHarnessPool({
      harness: "claude",
      edit: { action: "order", order: ["anthropic:key"] },
      asksToPutAhead: true,
      deps: w.deps,
    });
    if (refused.ok) {
      throw new Error("expected the order to be the operator's");
    }
    const card = {
      kind: "model-default" as const,
      setting: "harness-order" as const,
      provider: "anthropic",
      model: "anthropic",
      label: "Key",
      harness: "claude",
      harnessLabel: "Claude Code",
      accounts: refused.accounts ?? [],
      before: refused.before ?? [],
    };
    return { w, card, stored: structuredClone(w.records.get("claude")) };
  }

  it("writes exactly the order the card carries", () => {
    const { w, card } = asked();
    expect(card.before).toEqual(["anthropic:work", "anthropic:home", "anthropic:key"]);

    applyHarnessOrderRequest(card, w.deps);
    expect(w.records.get("claude")?.accounts.map((entry) => entry.profileId)).toEqual([
      "anthropic:key",
      "anthropic:work",
      "anthropic:home",
    ]);
  });

  it("writes nothing when an account came, or bills another way, since the card was raised", () => {
    const { w, card, stored } = asked();
    const otherBilling = card.accounts.map((account) => ({ ...account, phrase: "in_your_plan" as const }));
    expect(() => applyHarnessOrderRequest({ ...card, accounts: otherBilling }, w.deps)).toThrow(/Ask again/);

    w.records.set("claude", { accounts: [], ...stored, poolId: "studio" });
    expect(() => applyHarnessOrderRequest(card, w.deps)).toThrow(/account pool now/);
    w.records.set("claude", { accounts: [], ...stored });

    Object.assign(w.store.profiles, { "anthropic:new": signIn("new") });
    expect(() => applyHarnessOrderRequest(card, w.deps)).toThrow(/Ask again/);
    expect(w.records.get("claude")).toEqual(stored);
  });
});

describe("the operator's Allow on a harness-pool card", () => {
  // The card as the tool raises it: with the fingerprint of the key the account held then.
  const card = {
    kind: "harness-pool" as const,
    harness: "claude",
    harnessLabel: "Claude Code",
    profileId: "openai:key",
    provider: "openai",
    label: "OpenAI",
    phrase: "pay_per_use" as const,
    fingerprint: credentialIdentity(world().store, "openai:key"),
  };

  it("adds the account with the card as their yes", () => {
    const w = world();

    applyHarnessPoolRequest(card, w.deps);
    expect(w.records.get("claude")?.accounts.at(-1)).toEqual({
      profileId: "openai:key",
      yes: { at: NOW, via: "card", phrase: "pay_per_use", fingerprint: expect.stringMatching(/^key:/) },
    });
  });

  it("changes nothing for an account that is gone or bills another way than the card said", () => {
    const w = world();

    expect(() => applyHarnessPoolRequest({ ...card, phrase: "plan_can_cost_extra" }, w.deps)).toThrow(
      /bills another way/,
    );
    expect(() => applyHarnessPoolRequest({ ...card, profileId: "openai:gone" }, w.deps)).toThrow(/no longer connected/);
    expect(w.records.has("claude")).toBe(false);
  });

  it("changes nothing when another key was connected under the same id after the card was raised", () => {
    const w = world({ "openai:key": { type: "api_key", provider: "openai", key: "sk-other" } }); // secret-scan-ok: a test fixture

    expect(() => applyHarnessPoolRequest(card, w.deps)).toThrow(/holds another key/);
    expect(w.records.has("claude")).toBe(false);
  });

  it("adds another project's plan account with via=card when its card is approved, and refuses drift or unconfirmed cross-project billing cards", () => {
    const w = world({
      "anthropic:beta": signIn("beta"),
      "openai:beta-key": key("openai"),
    });
    let currentOwner = "Beta";
    w.deps.resolveOtherProject = (_poolId, profileId) =>
      profileId === "anthropic:beta" || profileId === "openai:beta-key"
        ? { accountProject: currentOwner, harnessProject: "Alpha" }
        : undefined;

    const otherProjectCard = {
      kind: "harness-pool" as const,
      harness: "claude",
      harnessLabel: "Claude Code",
      profileId: "anthropic:beta",
      provider: "anthropic",
      label: "Beta Sign-In",
      phrase: "in_your_plan" as const,
      code: "harness_pool_account_in_other_project" as const,
      otherProject: "Beta",
      harnessProject: "Alpha",
    };

    // Moving to a different project before Allow refuses as stale and writes nothing.
    currentOwner = "Gamma";
    expect(() => applyHarnessPoolRequest(otherProjectCard, w.deps)).toThrow(/Ask again/);
    expect(w.records.has("claude")).toBe(false);

    // Billing-only card (without cross-project confirmation) refuses when account belongs to another project.
    currentOwner = "Beta";
    expect(() =>
      applyHarnessPoolRequest(
        {
          ...card,
          profileId: "openai:beta-key",
          fingerprint: credentialIdentity(w.store, "openai:beta-key"),
        },
        w.deps,
      ),
    ).toThrow(/Beta/);
    expect(w.records.has("claude")).toBe(false);

    // Approved cross-project card writes the entry with via=card and the confirmed project.
    applyHarnessPoolRequest(otherProjectCard, w.deps);
    expect(w.records.get("claude")?.accounts.at(-1)).toEqual({
      profileId: "anthropic:beta",
      yes: { at: NOW, via: "card", phrase: "in_your_plan", otherProject: "Beta" },
    });
  });

  it("compares the card's pools by id at Allow: a harness bound elsewhere since, or a same-named project's other pool, is asked again", () => {
    const w = world({ "anthropic:beta": signIn("beta") });
    let ownerPools = ["pool-beta"];
    w.deps.resolveOtherProject = (poolId, profileId) =>
      profileId === "anthropic:beta"
        ? {
            accountProject: "Beta",
            harnessProject: "Alpha",
            accountPoolIds: ownerPools,
            harnessPoolId: poolId?.trim().toLowerCase() || "default",
          }
        : undefined;
    const raised = {
      kind: "harness-pool" as const,
      harness: "claude",
      harnessLabel: "Claude Code",
      profileId: "anthropic:beta",
      provider: "anthropic",
      label: "Beta Sign-In",
      phrase: "in_your_plan" as const,
      code: "harness_pool_account_in_other_project" as const,
      otherProject: "Beta",
      harnessProject: "Alpha",
      otherPoolIds: ["pool-beta"],
      harnessPoolId: "pool-alpha",
    };

    // Raised for the harness bound to pool-alpha; rebound to pool-gamma before Allow.
    w.records.set("claude", { accounts: [], poolId: "pool-gamma" });
    expect(() => applyHarnessPoolRequest(raised, w.deps)).toThrow(/Ask again/);
    expect(w.records.get("claude")?.accounts).toEqual([]);

    // Bound as asked, but the account now sits in another pool of a project with the same name.
    w.records.set("claude", { accounts: [], poolId: "pool-alpha" });
    ownerPools = ["pool-beta-2"];
    expect(() => applyHarnessPoolRequest(raised, w.deps)).toThrow(/Ask again/);
    expect(w.records.get("claude")?.accounts).toEqual([]);

    // As asked: written.
    ownerPools = ["pool-beta"];
    applyHarnessPoolRequest(raised, w.deps);
    expect(w.records.get("claude")?.accounts.at(-1)).toMatchObject({
      profileId: "anthropic:beta",
      yes: { via: "card", otherProject: "Beta" },
    });

    // An unbound harness is Default Pool's: a card raised for it holds while it stays unbound.
    const unbound = world({ "anthropic:beta": signIn("beta") });
    unbound.deps.resolveOtherProject = w.deps.resolveOtherProject;
    applyHarnessPoolRequest({ ...raised, harnessPoolId: "default" }, unbound.deps);
    expect(unbound.records.get("claude")?.accounts.at(-1)?.profileId).toBe("anthropic:beta");
  });
});

describe("adding another project's account to a harness's list", () => {
  it("refuses an operator add without confirmOtherProject, names both projects, and accepts with confirmOtherProject recording via=page", () => {
    const w = world({ "anthropic:beta": signIn("beta") });
    w.deps.resolveOtherProject = (_poolId, profileId) =>
      profileId === "anthropic:beta" ? { accountProject: "Beta", harnessProject: "Alpha" } : undefined;

    // Operator add without confirmOtherProject is refused and writes nothing.
    const refused = w.edit({ action: "add", profileId: "anthropic:beta" }, { via: "page" });
    expect(refused).toMatchObject({
      ok: false,
      code: "harness_pool_account_in_other_project",
      otherProject: "Beta",
      harnessProject: "Alpha",
      phrase: "in_your_plan",
    });
    expect(refused.ok === false && refused.message).toContain("Beta");
    expect(refused.ok === false && refused.message).toContain("Alpha");
    expect(w.records.has("claude")).toBe(false);

    // Non-operator (agent) add without yes is refused with the same code and writes nothing.
    const agentRefused = w.edit({ action: "add", profileId: "anthropic:beta" });
    expect(agentRefused).toMatchObject({
      ok: false,
      code: "harness_pool_account_in_other_project",
      otherProject: "Beta",
      harnessProject: "Alpha",
    });
    expect(w.records.has("claude")).toBe(false);

    // Operator add with confirmOtherProject succeeds and records yes with via=page.
    const confirmed = w.edit(
      { action: "add", profileId: "anthropic:beta" },
      { via: "page", confirmOtherProject: true },
    );
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.confirmedOtherProject).toBe("Beta");
    }
    expect(w.records.get("claude")?.accounts.at(-1)).toEqual({
      profileId: "anthropic:beta",
      yes: { at: NOW, via: "page", phrase: "in_your_plan", otherProject: "Beta" },
    });

    // Moving the already-confirmed account keeps its yes without asking again.
    expect(w.ids(w.edit({ action: "add", profileId: "anthropic:beta", position: 0 }))[0]).toBe("anthropic:beta");
  });

  it("requires confirmOtherProject for another project's billing account too, and leaves same-project adds unchanged", () => {
    const w = world({ "openai:beta-key": key("openai") });
    w.deps.resolveOtherProject = (_poolId, profileId) =>
      profileId === "openai:beta-key" ? { accountProject: "Beta", harnessProject: "Alpha" } : undefined;

    // Same-project plan account add is unchanged (no yes stored).
    const sameProject = w.edit({ action: "add", profileId: "anthropic:home", position: 0 }, { via: "page" });
    expect(sameProject.ok).toBe(true);
    expect(w.records.get("claude")?.accounts).toEqual([{ profileId: "anthropic:home" }]);

    // Another project's billing account is refused without confirmOtherProject.
    expect(w.edit({ action: "add", profileId: "openai:beta-key" }, { via: "page" })).toMatchObject({
      ok: false,
      code: "harness_pool_account_in_other_project",
      otherProject: "Beta",
      harnessProject: "Alpha",
      phrase: "pay_per_use",
    });

    // With confirmOtherProject, both fingerprint and otherProject are recorded in yes.
    const confirmed = w.edit(
      { action: "add", profileId: "openai:beta-key" },
      { via: "page", confirmOtherProject: true },
    );
    expect(confirmed.ok).toBe(true);
    expect(w.records.get("claude")?.accounts.at(-1)).toEqual({
      profileId: "openai:beta-key",
      yes: {
        at: NOW,
        via: "page",
        phrase: "pay_per_use",
        fingerprint: expect.stringMatching(/^key:/),
        otherProject: "Beta",
      },
    });
  });

  it("asks again when another project's account became the harness's own before Allow, so a card that said only some chats use it never lets it bill in the others", () => {
    const w = world({ "openai:beta-key": key("openai"), "anthropic:beta": signIn("beta") });
    let elsewhere = true;
    w.deps.resolveOtherProject = (_poolId, profileId) =>
      elsewhere && (profileId === "openai:beta-key" || profileId === "anthropic:beta")
        ? { accountProject: "Beta", harnessProject: "Alpha", accountPoolIds: ["pool-beta"], harnessPoolId: "default" }
        : undefined;
    const raised = {
      kind: "harness-pool" as const,
      harness: "claude",
      harnessLabel: "Claude Code",
      profileId: "openai:beta-key",
      provider: "openai",
      label: "Beta key",
      phrase: "pay_per_use" as const,
      fingerprint: credentialIdentity(w.store, "openai:beta-key"),
      code: "harness_pool_account_in_other_project" as const,
      otherProject: "Beta",
      harnessProject: "Alpha",
      otherPoolIds: ["pool-beta"],
      harnessPoolId: "default",
    };
    // The account moved into the harness's own pool (the resolver now finds it home) before Allow.
    elsewhere = false;
    expect(() => applyHarnessPoolRequest(raised, w.deps)).toThrow(/Ask again/);
    // A plan account card, and an older card with the name only, alike.
    const plan = { ...raised, profileId: "anthropic:beta", provider: "anthropic", phrase: "in_your_plan" as const };
    delete (plan as { fingerprint?: string }).fingerprint;
    expect(() => applyHarnessPoolRequest(plan, w.deps)).toThrow(/Ask again/);
    const { otherPoolIds: _ids, harnessPoolId: _pool, ...older } = raised;
    expect(() => applyHarnessPoolRequest(older, w.deps)).toThrow(/Ask again/);
    expect(w.records.has("claude")).toBe(false);
    // Still another project's: it applies.
    elsewhere = true;
    applyHarnessPoolRequest(raised, w.deps);
    expect(w.records.get("claude")?.accounts.at(-1)).toMatchObject({
      profileId: "openai:beta-key",
      yes: { via: "card", otherProject: "Beta" },
    });
  });

  it("says an add of another project's account is in the list only, and says nothing of the kind for its own", () => {
    const w = world({ "anthropic:beta": signIn("beta") });
    w.deps.resolveOtherProject = (_poolId, profileId) =>
      profileId === "anthropic:beta" ? { accountProject: "Beta", harnessProject: "Alpha" } : undefined;

    const confirmed = w.edit(
      { action: "add", profileId: "anthropic:beta" },
      { via: "page", confirmOtherProject: true },
    );
    expect(confirmed).toMatchObject({ ok: true, changed: true, inOtherProject: true });
    // Already there with its yes: moving it says so too.
    expect(w.edit({ action: "add", profileId: "anthropic:beta", position: 0 })).toMatchObject({
      ok: true,
      inOtherProject: true,
    });
    const own = w.edit({ action: "add", profileId: "anthropic:home" });
    expect(own.ok && "inOtherProject" in own).toBe(false);
  });

  it("fails closed when the account's project cannot be resolved or the resolver throws", () => {
    const w = world({ "anthropic:orphan": signIn("orphan") });
    w.deps.resolveOtherProject = () => ({
      accountProject: "an unresolved project",
      harnessProject: "Alpha",
      unresolved: true,
    });

    const unresolved = w.edit({ action: "add", profileId: "anthropic:orphan" }, { via: "page" });
    expect(unresolved).toMatchObject({
      ok: false,
      code: "harness_pool_account_in_other_project",
      unresolvedProject: true,
    });
    expect(w.records.has("claude")).toBe(false);

    // Throwing resolver also fails closed and writes nothing.
    w.deps.resolveOtherProject = () => {
      throw new Error("db unavailable");
    };
    const thrown = w.edit({ action: "add", profileId: "anthropic:orphan" }, { via: "page" });
    expect(thrown).toMatchObject({
      ok: false,
      code: "harness_pool_account_in_other_project",
      unresolvedProject: true,
    });
    expect(w.records.has("claude")).toBe(false);
  });
});

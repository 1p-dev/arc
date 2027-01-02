import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  machineSignInProfileId,
  registerMachineSignInProvider,
  unregisterMachineSignInProvider,
} from "../../canon/machine-sign-in.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { harnessSignInChangedAt, resetMachineFreshnessForTests } from "../../gateway/harness-pool/machine-sessions.js";
import { checkOnboardStatus } from "../auth-profiles/onboard-status.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../auth-profiles/store.js";
import type { AuthProfileStore, MachineSignInCredential } from "../auth-profiles/types.js";
import {
  type MachineSignInAccountChange,
  type MachineSignInAccountDeps,
  applyMachineSignIn,
  machineSignInAccountOf,
  recordMachineSignIn,
  toldEmail,
} from "./machine-sign-in-account.js";

/**
 * The account Arc keeps for a vendor CLI's own sign-in held on a paired computer (plan A-1126-42, generalised in
 * Step 4): a turn that ends well makes it signed in (creating it), a turn or open that fails on the sign-in marks it
 * expired or needs-verifying, the plan a session names is kept on it, the person's email is kept as told, and a
 * provider limit rests the whole account via its usage cooldown.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const NODE = "node-7f3a";
const ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER);
const PLAN = "Google AI Ultra";

const empty = (): AuthProfileStore => ({ version: 1, profiles: {} });

describe("the account from a session's turns", () => {
  it("is created by the first turn that ends well, signed in, with the computer's name", () => {
    const store = empty();
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        computerName: "Studio",
        now: NOW,
        change: { kind: "turn-ok" },
      }),
    ).toBe(true);
    expect(store.profiles[ID]).toEqual({
      type: "machine",
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      status: "signed-in",
      statusAt: NOW,
      metadata: { computerName: "Studio", identityAnchored: "1" },
    });
  });

  it("works identically for any registered own-sign-in provider", () => {
    const customProvider = "acme-own-cli";
    registerMachineSignInProvider(customProvider, "acme");
    try {
      const store = empty();
      const customId = machineSignInProfileId(NODE, customProvider);
      expect(
        applyMachineSignIn(store, {
          provider: customProvider,
          nodeId: NODE,
          computerName: "Lab",
          now: NOW,
          change: { kind: "turn-ok" },
        }),
      ).toBe(true);
      expect(machineSignInAccountOf(store, { nodeId: NODE }, customProvider)).toEqual({
        type: "machine",
        provider: customProvider,
        nodeId: NODE,
        status: "signed-in",
        statusAt: NOW,
        metadata: { computerName: "Lab", identityAnchored: "1" },
      });
      expect(store.profiles[customId]).toBeDefined();
    } finally {
      unregisterMachineSignInProvider(customProvider);
    }
  });

  it("keeps the plan a session named in its metadata, creating the account signed in, and keeps a status it has", () => {
    const store = empty();
    const plan = (name: string, now: number) =>
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        now,
        change: { kind: "plan", name },
      });
    expect(plan(PLAN, NOW)).toBe(true);
    expect(store.profiles[ID]).toMatchObject({
      status: "signed-in",
      metadata: { plan: PLAN, planAt: String(NOW) },
    });
    // Same plan within the 1h refresh throttle writes nothing.
    expect(plan(PLAN, NOW + 1)).toBe(false);
    // Same plan after 1h refreshes planAt so last-read stays current.
    expect(plan(PLAN, NOW + 60 * 60_000)).toBe(true);
    expect(store.profiles[ID]).toMatchObject({
      status: "signed-in",
      metadata: { plan: PLAN, planAt: String(NOW + 60 * 60_000) },
    });
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 60 * 60_000 + 2,
      change: { kind: "failed", status: "expired" },
    });
    // Tier change updates plan and planAt immediately regardless of throttle.
    expect(plan("Google AI Pro", NOW + 60 * 60_000 + 3)).toBe(true);
    expect(store.profiles[ID]).toMatchObject({
      status: "expired",
      metadata: { plan: "Google AI Pro", planAt: String(NOW + 60 * 60_000 + 3) },
    });
  });

  it("a later turn with nothing new writes nothing, and a new computer name is kept with the status time", () => {
    const store = empty();
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      computerName: "Studio",
      now: NOW,
      change: { kind: "turn-ok" },
    });
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        computerName: "Studio",
        now: NOW + 1,
        change: { kind: "turn-ok" },
      }),
    ).toBe(false);
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        computerName: "Studio Mac",
        now: NOW + 2,
        change: { kind: "turn-ok" },
      }),
    ).toBe(true);
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      statusAt: NOW,
      metadata: { computerName: "Studio Mac" },
    });
  });

  it("never writes over another kind of entry at that id", () => {
    const store = {
      version: 1,
      profiles: { [ID]: { type: "api_key", provider: "google-antigravity", key: "k" } }, // secret-scan-ok: a test fixture
    } as unknown as AuthProfileStore;
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        now: NOW,
        change: { kind: "turn-ok" },
      }),
    ).toBe(false);
    expect(store.profiles[ID]?.type).toBe("api_key");
  });
});

describe("statuses from failures", () => {
  it("a sign-in failure marks it expired, creating it when there is none; a turn that ends well signs it in again", () => {
    const store = empty();
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "failed", status: "expired" },
    });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      status: "expired",
      statusAt: NOW,
    });
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 5,
      change: { kind: "turn-ok" },
    });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      status: "signed-in",
      statusAt: NOW + 5,
    });
  });

  it("an eligibility answer marks it needs-verifying, and a turn that ends well clears that", () => {
    const store = empty();
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "failed", status: "needs-verifying" },
    });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)?.status).toBe(
      "needs-verifying",
    );
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 2,
      change: { kind: "turn-ok" },
    });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)?.status).toBe("signed-in");
  });
});

describe("what the person told", () => {
  it("keeps a told email marked as told, and a told status; a later turn keeps the email", () => {
    const store = empty();
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "turn-ok" },
    });
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 1,
      change: { kind: "told", email: "sam@example.com", status: "needs-verifying" },
    });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      email: "sam@example.com",
      status: "needs-verifying",
      metadata: { emailTold: "1" },
    });
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 2,
      change: { kind: "turn-ok" },
    });
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)?.email).toBe("sam@example.com");
  });

  it("an email told with no status updates an account, and creates none", () => {
    const store = empty();
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        now: NOW,
        change: { kind: "told", email: "sam@example.com" },
      }),
    ).toBe(false);
    expect(store.profiles).toEqual({});
  });

  it("keeps only an address", () => {
    expect(toldEmail("  sam@example.com ")).toBe("sam@example.com");
    expect(toldEmail("not an email")).toBeUndefined();
    expect(toldEmail(`${"a".repeat(260)}@example.com`)).toBeUndefined();
    expect(toldEmail(7)).toBeUndefined();
  });
});

describe("whole-account resting, from a turn's provider limit", () => {
  function fakeDeps(start: AuthProfileStore = empty()) {
    const store = start;
    const deps: MachineSignInAccountDeps = {
      read: () => store,
      update: vi.fn(async ({ updater }) => {
        await updater(store);
        return store;
      }),
      markCooldown: vi.fn(async ({ profileId, until, reason }) => {
        store.usageStats = {
          ...store.usageStats,
          [profileId]: { usageCooldownUntil: until, usageCooldownReason: reason },
        };
      }),
      clearCooldown: vi.fn(async ({ profileId }) => {
        delete store.usageStats?.[profileId];
      }),
    };
    return { store, deps };
  }

  it("writes the rest with the usage cooldown's own writer, creating the account signed in when it has none", async () => {
    const { store, deps } = fakeDeps();
    const rest = { until: NOW + 15 * 60_000, reason: "limit" };
    await recordMachineSignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "resting", rest } },
      deps,
    );
    expect(machineSignInAccountOf(store, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)?.status).toBe("signed-in");
    expect(deps.markCooldown).toHaveBeenCalledWith(expect.objectContaining({ profileId: ID, ...rest }));
    expect(store.usageStats?.[ID]?.usageCooldownUntil).toBe(rest.until);
  });

  describe("after another account signs in there", () => {
    const OLD = "old@example.com";
    const NEW = "new@example.com";
    const changedAt = () => harnessSignInChangedAt({ harness: "antigravity", nodeId: NODE });
    const REST = { until: NOW + 3_600_000, reason: "limit" };
    async function recorder(clock?: { at: number }) {
      const world = fakeDeps();
      const deps = { ...world.deps, clock: () => clock?.at ?? NOW };
      const record = (change: MachineSignInAccountChange, now = NOW) =>
        recordMachineSignIn({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now, change }, deps);
      await record({ kind: "turn-ok" });
      return { ...world, record };
    }
    async function restingOn(email: string, clock?: { at: number }) {
      const world = await recorder(clock);
      await world.record({ kind: "probed", email });
      await world.record({ kind: "resting", rest: REST });
      return world;
    }
    const until = (store: AuthProfileStore) => store.usageStats?.[ID]?.usageCooldownUntil;
    const meta = (store: AuthProfileStore) => (store.profiles[ID] as MachineSignInCredential).metadata;

    beforeEach(() => resetMachineFreshnessForTests());
    afterEach(() => resetMachineFreshnessForTests());

    it("keeps the rest until the operator confirms it, and stamps the change when it is recorded", async () => {
      const clock = { at: NOW + 40 };
      const { store, record } = await restingOn(OLD, clock);
      expect(changedAt()).toBeUndefined();

      await record({ kind: "probed", email: NEW }, NOW + 1);
      expect(changedAt()).toBe(NOW + 40);
      expect(meta(store)?.accountMovedAt).toBe(String(NOW + 1));
      expect(until(store)).toBe(REST.until);

      await record({ kind: "confirmed" }, NOW + 2);
      expect(until(store)).toBeUndefined();
    });

    it("keeps the rest when the same account is seen, told or signed in again", async () => {
      const { store, record } = await restingOn(OLD);
      await record({ kind: "probed", email: OLD.toUpperCase() }, NOW + 1);
      expect(changedAt()).toBeUndefined();

      await record({ kind: "told", status: "signed-in", email: NEW }, NOW + 2);
      expect(changedAt()).toBe(NOW);
      expect(meta(store)?.signInUnreadSince).toBe(String(NOW + 2));
      await record({ kind: "probed", email: OLD }, NOW + 3);
      expect(meta(store)).not.toHaveProperty("signInUnreadSince");
      expect(meta(store)).not.toHaveProperty("accountMovedAt");
      expect(until(store)).toBe(REST.until);
    });

    it("keeps the rest when the earlier email was only told, whichever way the new one comes", async () => {
      const { store, record } = await recorder();
      await record({ kind: "told", email: OLD });
      await record({ kind: "resting", rest: REST });
      await record({ kind: "probed", email: NEW }, NOW + 1);
      expect(changedAt()).toBeUndefined();
      await record({ kind: "confirmed" }, NOW + 2);
      expect(store.profiles[ID]).toMatchObject({ email: NEW });
      expect(until(store)).toBe(REST.until);
    });

    it("counts a told email as seen once a status read shows it", async () => {
      const { store, record } = await recorder();
      await record({ kind: "told", email: OLD });
      await record({ kind: "probed", email: OLD });
      expect(meta(store)).not.toHaveProperty("emailTold");
      await record({ kind: "resting", rest: REST });
      await record({ kind: "probed", email: NEW }, NOW + 1);
      await record({ kind: "confirmed" }, NOW + 2);
      expect(until(store)).toBeUndefined();
    });

    it("takes nothing from a status read begun before the sign-in was made again", async () => {
      const { store, record } = await recorder();
      await record({ kind: "probed", email: OLD });
      await record({ kind: "signed-in-again" }, NOW + 10);
      await record({ kind: "probed", email: OLD, begunAt: NOW + 5 }, NOW + 12);
      expect(meta(store)?.signInUnreadSince).toBe(String(NOW + 10));
      await record({ kind: "probed", email: OLD, begunAt: NOW + 10 }, NOW + 14);
      expect(meta(store)).not.toHaveProperty("signInUnreadSince");
    });

    it("computes the move from the locked pre-update account when another write lands before the lock", async () => {
      const world = await restingOn(OLD);
      const staleSnapshot = structuredClone(world.store);
      const racedDeps: MachineSignInAccountDeps = {
        ...world.deps,
        read: () => staleSnapshot,
        update: vi.fn(async ({ updater }) => {
          applyMachineSignIn(world.store, {
            provider: GOOGLE_ANTIGRAVITY_PROVIDER,
            nodeId: NODE,
            now: NOW + 1,
            change: { kind: "probed", email: NEW },
          });
          await updater(world.store);
          return world.store;
        }),
      };
      await recordMachineSignIn(
        { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW + 2, change: { kind: "probed", email: NEW } },
        racedDeps,
      );
      expect(changedAt()).toBeUndefined();
      expect(until(world.store)).toBe(REST.until);
    });
  });

  describe("a limit only a turn's text told of", () => {
    const rest = { until: NOW + 6 * 86_400_000, reason: "limit", untilIfUnread: NOW + 900_000 };
    beforeEach(() => resetMachineFreshnessForTests());
    afterEach(() => resetMachineFreshnessForTests());

    it.each([
      ["until the reset the quota read shows", { state: "spent" as const, resetAt: NOW + 7_200_000 }, NOW + 7_200_000],
      ["for the short time when the quota can't be read", { state: "unread" as const }, rest.untilIfUnread],
      ["not at all when the quota isn't used up", { state: "left" as const }, undefined],
    ])("rests the sign-in %s", async (_name, answer, expected) => {
      const { store, deps } = fakeDeps();
      const quotaSpent = vi.fn(async () => answer);
      await recordMachineSignIn(
        { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "resting", rest } },
        { ...deps, quotaSpent },
      );
      expect(quotaSpent).toHaveBeenCalledWith({ provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE });
      expect(store.usageStats?.[ID]?.usageCooldownUntil).toBe(expected);
    });

    it("rests nothing when the sign-in was made again while the quota was read", async () => {
      const { store, deps } = fakeDeps();
      const record = (change: MachineSignInAccountChange, more: Partial<MachineSignInAccountDeps> = {}) =>
        recordMachineSignIn(
          { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change },
          { ...deps, ...more },
        );
      const quotaSpent = async () => {
        await record({ kind: "signed-in-again" });
        return { state: "spent" as const };
      };
      await record({ kind: "resting", rest }, { quotaSpent });
      expect(store.usageStats?.[ID]).toBeUndefined();
    });

    it("rests nothing when the sign-in was made again while waiting for the store lock", async () => {
      const { store, deps } = fakeDeps();
      const quotaSpent = vi.fn(async () => ({ state: "spent" as const }));
      const racedDeps: MachineSignInAccountDeps = {
        ...deps,
        quotaSpent,
        update: vi.fn(async ({ updater }) => {
          await recordMachineSignIn(
            { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "signed-in-again" } },
            deps,
          );
          await updater(store);
          return store;
        }),
      };
      await recordMachineSignIn(
        { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "resting", rest } },
        racedDeps,
      );
      expect(quotaSpent).not.toHaveBeenCalled();
      expect(store.usageStats?.[ID]).toBeUndefined();
    });
  });

  it("a turn that ends well on a signed-in account takes no lock", async () => {
    const { deps } = fakeDeps();
    await recordMachineSignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "turn-ok" } },
      deps,
    );
    vi.mocked(deps.update).mockClear();
    await recordMachineSignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW + 1, change: { kind: "turn-ok" } },
      deps,
    );
    expect(deps.update).not.toHaveBeenCalled();
  });
});

describe("through the real store", () => {
  it("writes the account through the store's locked update, rests it, and the Accounts row shows the rest", async () => {
    await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "plan", name: PLAN },
    });
    const account = await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      computerName: "Studio",
      now: NOW,
      change: { kind: "turn-ok" },
    });
    expect(account).toMatchObject({
      type: "machine",
      status: "signed-in",
      metadata: { computerName: "Studio", plan: PLAN },
    });
    const until = Date.now() + 60 * 60_000;
    await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "resting", rest: { until, reason: "5h-limit" } },
    });
    const stored = loadAuthProfileStore();
    expect(machineSignInAccountOf(stored, { nodeId: NODE }, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      status: "signed-in",
      nodeId: NODE,
    });
    expect(stored.usageStats?.[ID]?.usageCooldownUntil).toBe(until);
    // Provider health skips these accounts, so the row carries the rest itself.
    const row = checkOnboardStatus(resolvePlayerOneStateDir()).providers.find((one) => one.id === ID);
    expect(row?.machineSignIn).toMatchObject({ status: "signed-in", restingUntil: until });
    await updateAuthProfileStoreWithLock({
      updater: (store) => {
        delete store.profiles[ID];
        delete store.usageStats?.[ID];
        return true;
      },
    });
  });
});

describe("no read on the computer", () => {
  it("no file of the account's, the setup's or the session start's launches a command on the computer", () => {
    const files = [
      "./machine-sign-in-account.ts",
      "./machine-sign-in-usage.ts",
      "./sign-in.ts",
      "./setup-own-sign-in.ts",
      "./setup-account-check.ts",
      "./setup-report.ts",
      "../tools/harness-setup.ts",
      "../../acp/control-plane/own-sign-in-account.ts",
      "../../acp/control-plane/harness-endpoint.runtime.ts",
      "../../../extensions/google-antigravity/index.ts",
      "../../../extensions/google-antigravity/antigravity-sign-in.ts",
      "../../../extensions/google-antigravity/antigravity-setup.ts",
      "../../../extensions/google-antigravity/antigravity-quota.ts",
    ];
    for (const file of files) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(text, file).not.toMatch(/["']-p["']|["']\/usage["']/u);
      expect(text, file).not.toMatch(
        /runComputerCommand|runAgyUsage|withComputerCli|AGY_USAGE_COMMAND|readAgySignInOnce|\.transport\(|transport\.open/u,
      );
    }
  });
});

describe("a probe on an account that exists", () => {
  const HOME_ACCOUNT_ID = machineSignInProfileId(NODE, GOOGLE_ANTIGRAVITY_PROVIDER, "agy2-home");

  it("keeps the email it saw on an anchored account, never the status, the told email or the time", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [ID]: {
          type: "machine",
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          nodeId: NODE,
          status: "expired",
          statusAt: NOW - 5_000,
          email: "told@example.test", // pii-ok
          metadata: { emailTold: "1", identityAnchored: "1" },
        },
      },
    };
    const changed = applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "probed", email: "seen@example.test" }, // pii-ok
    });
    expect(changed).toBe(true);
    expect(store.profiles[ID]).toEqual({
      type: "machine",
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      status: "expired",
      statusAt: NOW - 5_000,
      email: "told@example.test", // pii-ok
      // Another account than the anchor: marked drifted, the told anchor kept (machine-sign-in-identity.test.ts).
      metadata: {
        emailTold: "1",
        identityAnchored: "1",
        seenEmail: "seen@example.test", // pii-ok
        identityDriftAt: String(NOW),
      },
    });
    // The same email again changes nothing.
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        now: NOW + 1,
        change: { kind: "probed", email: "seen@example.test" }, // pii-ok
      }),
    ).toBe(false);
  });

  it("never makes the account's own home's account, and keeps the seen email on a new home's", () => {
    const store = empty();
    expect(
      applyMachineSignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        now: NOW,
        change: { kind: "probed", email: "seen@example.test" }, // pii-ok
      }),
    ).toBe(false);
    expect(store.profiles[ID]).toBeUndefined();
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      home: "agy2-home",
      now: NOW,
      change: { kind: "probed", email: "seen@example.test" }, // pii-ok
    });
    expect(store.profiles[HOME_ACCOUNT_ID]).toMatchObject({
      email: "seen@example.test", // pii-ok
      metadata: { seenEmail: "seen@example.test" }, // pii-ok
    });
  });
});

describe("a probe that shows no sign-in there", () => {
  const probed = (store: AuthProfileStore, change: { email?: string; gone?: true }) =>
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "probed", ...change },
    });

  it("is marked once, keeps the email seen before, and is unmarked by the next sign-in seen", () => {
    const store = empty();
    applyMachineSignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "turn-ok" },
    });
    probed(store, { email: "seen@example.test" }); // pii-ok
    const before = structuredClone(store.profiles[ID]);

    expect(probed(store, { gone: true })).toBe(true);
    expect(store.profiles[ID]).toEqual({
      ...before,
      metadata: { ...before?.metadata, seenEmail: "seen@example.test", signInGone: "1" }, // pii-ok
    });
    expect(probed(store, { gone: true })).toBe(false);

    expect(probed(store, { email: "seen@example.test" })).toBe(true); // pii-ok
    expect(store.profiles[ID]).toEqual(before);
  });

  it("makes no account", () => {
    const store = empty();
    expect(probed(store, { gone: true })).toBe(false);
    expect(store.profiles).toEqual({});
  });
});

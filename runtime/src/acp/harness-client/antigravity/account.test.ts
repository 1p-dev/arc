import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { checkOnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { loadAuthProfileStore, updateAuthProfileStoreWithLock } from "../../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../../agents/auth-profiles/types.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../../canon/machine-sign-in.js";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import { type AgyAccountDeps, agySignInAccountOf, applyAgySignIn, recordAgySignIn, toldEmail } from "./account.js";
import { AgyQuotaWatch, type AgySignInEvent } from "./quota.js";

/**
 * The account Arc keeps for the Google sign-in the user's own Antigravity CLI holds on their computer (plan A-1126-42,
 * part B), from what the sessions themselves see: a turn that ends well makes it signed in (creating it), a turn or open
 * that fails on the sign-in marks it expired or needs-verifying, the plan a session names is kept on it, the person's
 * email is kept as told, and a Google limit rests the whole account: its usage cooldown is the one store of that rest.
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
      applyAgySignIn(store, {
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
      metadata: { computerName: "Studio" },
    });
  });

  it("keeps the plan a session named in its metadata, creating the account signed in, and keeps a status it has", () => {
    const store = empty();
    const plan = (name: string, now: number) =>
      applyAgySignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        now,
        change: { kind: "plan", name },
      });
    expect(plan(PLAN, NOW)).toBe(true);
    expect(store.profiles[ID]).toMatchObject({ status: "signed-in", metadata: { plan: PLAN } });
    expect(plan(PLAN, NOW + 1)).toBe(false);
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 2,
      change: { kind: "failed", status: "expired" },
    });
    expect(plan("Google AI Pro", NOW + 3)).toBe(true);
    expect(store.profiles[ID]).toMatchObject({ status: "expired", metadata: { plan: "Google AI Pro" } });
  });

  it("a later turn with nothing new writes nothing, and a new computer name is kept with the status time", () => {
    const store = empty();
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      computerName: "Studio",
      now: NOW,
      change: { kind: "turn-ok" },
    });
    expect(
      applyAgySignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        computerName: "Studio",
        now: NOW + 1,
        change: { kind: "turn-ok" },
      }),
    ).toBe(false);
    expect(
      applyAgySignIn(store, {
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE,
        computerName: "Studio Mac",
        now: NOW + 2,
        change: { kind: "turn-ok" },
      }),
    ).toBe(true);
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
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
      applyAgySignIn(store, {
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
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "failed", status: "expired" },
    });
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      status: "expired",
      statusAt: NOW,
    });
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 5,
      change: { kind: "turn-ok" },
    });
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      status: "signed-in",
      statusAt: NOW + 5,
    });
  });

  it("Google's eligibility answer marks it needs-verifying, and a turn that ends well clears that", () => {
    const store = empty();
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "failed", status: "needs-verifying" },
    });
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)?.status).toBe("needs-verifying");
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 2,
      change: { kind: "turn-ok" },
    });
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)?.status).toBe("signed-in");
  });

  it("a session's failed turns and its good ones tell the account, without holding up the watch", () => {
    const events: AgySignInEvent[] = [];
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1" },
      { now: () => NOW, onSignIn: (event) => void events.push(event) },
    );
    watch.noteSignInFailure(
      Object.assign(new Error("Antigravity CLI prompt failed: Authentication required"), { rpcCode: -32000 }),
    );
    watch.noteSignInFailure({
      message: "failed",
      rpcData: { message: "You are not eligible for Antigravity. Verify your account." },
    });
    watch.noteSignInFailure(new Error("Antigravity CLI prompt failed: 429 RESOURCE_EXHAUSTED"));
    watch.afterSuccess();
    expect(events).toEqual([
      { kind: "failed", status: "expired" },
      { kind: "failed", status: "needs-verifying" },
      { kind: "turn-ok" },
    ]);
  });
});

describe("what the person told", () => {
  it("keeps a told email marked as told, and a told status; a later turn keeps the email", () => {
    const store = empty();
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "turn-ok" },
    });
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 1,
      change: { kind: "told", email: "sam@example.com", status: "needs-verifying" },
    });
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
      email: "sam@example.com",
      status: "needs-verifying",
      metadata: { emailTold: "1" },
    });
    applyAgySignIn(store, {
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW + 2,
      change: { kind: "turn-ok" },
    });
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)?.email).toBe("sam@example.com");
  });

  it("an email told with no status updates an account, and creates none", () => {
    const store = empty();
    expect(
      applyAgySignIn(store, {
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

describe("whole-account resting, from a turn's Google limit", () => {
  it("rests the whole account for the fallback, since Google does not say when its limit resets", () => {
    const events: AgySignInEvent[] = [];
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1" },
      { now: () => NOW, onSignIn: (event) => void events.push(event) },
    );
    watch.afterFailure(true);
    expect(events).toEqual([{ kind: "resting", rest: { until: NOW + 15 * 60_000, reason: "limit" } }]);
    watch.afterFailure(false);
    expect(events).toHaveLength(1);
  });

  function fakeDeps(start: AuthProfileStore = empty()) {
    const store = start;
    const deps: AgyAccountDeps = {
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
    };
    return { store, deps };
  }

  it("writes the rest with the usage cooldown's own writer, creating the account signed in when it has none", async () => {
    const { store, deps } = fakeDeps();
    const rest = { until: NOW + 15 * 60_000, reason: "limit" };
    await recordAgySignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "resting", rest } },
      deps,
    );
    expect(agySignInAccountOf(store, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)?.status).toBe("signed-in");
    expect(deps.markCooldown).toHaveBeenCalledWith(expect.objectContaining({ profileId: ID, ...rest }));
    expect(store.usageStats?.[ID]?.usageCooldownUntil).toBe(rest.until);
  });

  it("a turn that ends well on a signed-in account takes no lock", async () => {
    const { deps } = fakeDeps();
    await recordAgySignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW, change: { kind: "turn-ok" } },
      deps,
    );
    vi.mocked(deps.update).mockClear();
    await recordAgySignIn(
      { provider: GOOGLE_ANTIGRAVITY_PROVIDER, nodeId: NODE, now: NOW + 1, change: { kind: "turn-ok" } },
      deps,
    );
    expect(deps.update).not.toHaveBeenCalled();
  });
});

describe("through the real store", () => {
  it("writes the account through the store's locked update, rests it, and the Accounts row shows the rest", async () => {
    await recordAgySignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "plan", name: PLAN },
    });
    const account = await recordAgySignIn({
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
    await recordAgySignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: NODE,
      now: NOW,
      change: { kind: "resting", rest: { until, reason: "5h-limit" } },
    });
    const stored = loadAuthProfileStore();
    expect(agySignInAccountOf(stored, NODE, GOOGLE_ANTIGRAVITY_PROVIDER)).toMatchObject({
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
      "./account.ts",
      "./sign-in.ts",
      "./setup-check.ts",
      "../../control-plane/own-sign-in-account.ts",
      "../../control-plane/harness-endpoint.runtime.ts",
      "../../../agents/harnesses/setup-own-sign-in.ts",
      "../../../agents/harnesses/setup-account-check.ts",
      "../../../agents/harnesses/setup-report.ts",
      "../../../agents/tools/harness-setup.ts",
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

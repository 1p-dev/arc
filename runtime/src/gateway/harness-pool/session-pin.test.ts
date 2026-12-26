import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";

// The harness pool's account for a session, written on the session's own row (account placement part 3), so it
// outlives the gateway and the session's key. Bookkeeping: a write that fails is logged, never thrown.

const store = vi.hoisted(() => ({ entry: undefined as SessionEntry | undefined, fail: false }));

vi.mock("../session-utils.lookup.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    storePath: "/tmp/sessions.json",
    canonicalKey: sessionKey,
    entry: store.entry,
  }),
}));
vi.mock("../../config/sessions/store.js", () => ({
  updateSessionStoreEntry: async (params: {
    update: (entry: SessionEntry) => Promise<Partial<SessionEntry> | null>;
  }) => {
    if (store.fail) {
      throw new Error("store fault");
    }
    if (!store.entry) {
      return null;
    }
    const patch = await params.update(store.entry);
    if (patch) {
      store.entry = { ...store.entry, ...patch };
    }
    return store.entry;
  },
}));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { clearSessionAccount, recordSessionAccount } = await import("./session-pin.js");

beforeEach(() => {
  store.entry = { sessionId: "s", updatedAt: 1 } as SessionEntry;
  store.fail = false;
});

describe("the harness pool's account on the session row", () => {
  it("records the provider's account with when, and keeps another provider's", async () => {
    store.entry = { ...store.entry, harnessAccounts: { "openai-codex": { profileId: "c", at: 1 } } } as SessionEntry;
    await recordSessionAccount({ sessionKey: "k", provider: "Anthropic", profileId: "anthropic:d4", now: 50 });
    expect(store.entry?.harnessAccounts).toEqual({
      "openai-codex": { profileId: "c", at: 1 },
      anthropic: { profileId: "anthropic:d4", at: 50 },
    });
  });

  it("records the harness conversation a pin was made for, and writes again when the conversation changes", async () => {
    await recordSessionAccount({
      sessionKey: "k",
      provider: "anthropic",
      profileId: "d1",
      conversation: "c-a",
      now: 5,
    });
    expect(store.entry?.harnessAccounts).toEqual({ anthropic: { profileId: "d1", at: 5, conversation: "c-a" } });
    // The same account and conversation: nothing to write.
    await recordSessionAccount({
      sessionKey: "k",
      provider: "anthropic",
      profileId: "d1",
      conversation: "c-a",
      now: 9,
    });
    expect(store.entry?.harnessAccounts?.anthropic?.at).toBe(5);
    // The same account for another conversation of the key: the row says which.
    await recordSessionAccount({
      sessionKey: "k",
      provider: "anthropic",
      profileId: "d1",
      conversation: "c-b",
      now: 9,
    });
    expect(store.entry?.harnessAccounts).toEqual({ anthropic: { profileId: "d1", at: 9, conversation: "c-b" } });
  });

  it("renews the same account's time once when another provider's is newer, also after the clock was set back", async () => {
    store.entry = {
      ...store.entry,
      harnessAccounts: { anthropic: { profileId: "a", at: 10 }, "openai-codex": { profileId: "c", at: 20 } },
    } as SessionEntry;
    const serve = (now: number) =>
      recordSessionAccount({ sessionKey: "k", provider: "anthropic", profileId: "a", now });
    await serve(15);
    expect(store.entry?.harnessAccounts?.anthropic).toEqual({ profileId: "a", at: 21 });
    await serve(30);
    expect(store.entry?.harnessAccounts).toEqual({
      anthropic: { profileId: "a", at: 21 },
      "openai-codex": { profileId: "c", at: 20 },
    });
  });

  it("remembers the accounts a session fell over from, and forgets them once it is back", async () => {
    const serve = (profileId: string, fellFrom?: string) =>
      recordSessionAccount({
        sessionKey: "k",
        provider: "anthropic",
        profileId,
        ...(fellFrom ? { fellFrom } : {}),
        now: 5,
      });
    await serve("plan");
    await serve("key", "plan");
    await serve("other-key", "key");
    expect(store.entry?.harnessAccounts?.anthropic).toMatchObject({ profileId: "other-key", left: ["key", "plan"] });
    await serve("plan");
    expect(store.entry?.harnessAccounts?.anthropic).toEqual({ profileId: "plan", at: 5 });
  });

  it("counts how often a session left a plan, across its stays there, and when the plan resets", async () => {
    const serve = (profileId: string, more: Partial<Parameters<typeof recordSessionAccount>[0]> = {}) =>
      recordSessionAccount({ sessionKey: "k", provider: "anthropic", profileId, now: 5, ...more });
    const pin = () => store.entry?.harnessAccounts?.anthropic;
    await serve("key", { fellFrom: "plan", facts: { leftPlan: { plan: "plan", resetsAt: 50 } } });
    const plans = { plan: { left: 1, at: 5, resetsAt: 50 } };
    expect(pin()).toEqual({ profileId: "key", at: 5, left: ["plan"], plans });
    await serve("plan");
    expect(pin()).toEqual({ profileId: "plan", at: 5, plans });
    await serve("key", { fellFrom: "plan", facts: { leftPlan: { plan: "plan" } } });
    expect(pin()?.plans).toEqual({ plan: { left: 2, at: 5 } });
  });

  it("keeps the plans a new session started in place of, also when another of its requests was recorded first", async () => {
    const serve = (leftBefore?: string[]) =>
      recordSessionAccount({
        sessionKey: "k",
        provider: "anthropic",
        profileId: "key",
        ...(leftBefore ? { leftBefore } : {}),
        now: 5,
      });
    await serve();
    expect(store.entry?.harnessAccounts?.anthropic).toEqual({ profileId: "key", at: 5 });
    await serve(["plan"]);
    expect(store.entry?.harnessAccounts?.anthropic).toMatchObject({ profileId: "key", left: ["plan"] });
    await serve();
    expect(store.entry?.harnessAccounts?.anthropic).toMatchObject({ profileId: "key", left: ["plan"] });
  });

  it("clears only the account it was asked to clear", async () => {
    store.entry = {
      ...store.entry,
      harnessAccounts: { anthropic: { profileId: "anthropic:d2", at: 1 } },
    } as SessionEntry;
    await clearSessionAccount({ sessionKey: "k", provider: "anthropic", profileId: "anthropic:other" });
    expect(store.entry?.harnessAccounts).toEqual({ anthropic: { profileId: "anthropic:d2", at: 1 } });
    await clearSessionAccount({ sessionKey: "k", provider: "anthropic", profileId: "anthropic:d2" });
    expect(store.entry?.harnessAccounts).toBeUndefined();
  });

  it("writes nothing for a session with no row, and never throws on a store fault", async () => {
    store.entry = undefined;
    await expect(
      recordSessionAccount({ sessionKey: "k", provider: "anthropic", profileId: "anthropic:d4" }),
    ).resolves.toBeUndefined();
    store.entry = { sessionId: "s", updatedAt: 1 } as SessionEntry;
    store.fail = true;
    await expect(
      recordSessionAccount({ sessionKey: "k", provider: "anthropic", profileId: "anthropic:d4" }),
    ).resolves.toBeUndefined();
  });
});

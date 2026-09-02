import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emitStoreOpenFailure,
  emitStoreSchemaUnknown,
  resetStoreOpenFailureListenersForTest,
  resetStoreSchemaUnknownListenersForTest,
} from "../agents/store-open-events.js";
import {
  formatStoreFailureNotice,
  formatStoreSchemaUnknownNotice,
  installStoreFailureNotices,
} from "./store-failure-notices.js";

afterEach(() => {
  resetStoreOpenFailureListenersForTest();
  resetStoreSchemaUnknownListenersForTest();
});

function harness() {
  const append = vi.fn().mockResolvedValue({ ok: true });
  const unsub = installStoreFailureNotices({
    append: append as never,
    resolveSessionKey: () => "agent:main:main",
    now: () => 1_700_000_000_000,
  });
  return { append, unsub };
}

describe("store failure notices", () => {
  it("says nothing at all on a healthy boot", async () => {
    // The negative is the one that decides whether operators keep reading these:
    // a boot notice that fires on every start teaches them to ignore the one
    // that matters. Nothing failed here, so nothing is written.
    const { append, unsub } = harness();
    await Promise.resolve();
    expect(append).not.toHaveBeenCalled();
    unsub();
  });

  it("tells the operator what the instance is serving instead, not that a store is unavailable", () => {
    const providers = formatStoreFailureNotice({
      store: "providers",
      error: "SQLITE_BUSY: database is locked",
      retries: false,
    });
    expect(providers).toContain("served from openclaw.json");
    expect(providers).toContain("may not be the ones you set");
    expect(providers).toContain("SQLITE_BUSY: database is locked");
    expect(providers).not.toContain("store unavailable");

    const routing = formatStoreFailureNotice({
      store: "routing",
      error: "disk I/O error",
      retries: true,
    });
    expect(routing).toContain("platform default chain");
    expect(routing).toContain("disk I/O error");
  });

  it("promises recovery only where recovery happens", () => {
    // This assertion was written the other way round two hours before #561:
    // routing was reset by flushRouterCaches and nothing called the providers
    // reset, so the providers notice had to say the instance would NOT fix
    // itself. #561 wired the providers reset into flushModelProviderCaches, so
    // the fact changed and the assertion follows it.
    //
    // What is being pinned is not which store answers which way. It is that the
    // notice's promise tracks the `retries` flag rather than being decided by
    // the store's name -- so a store that genuinely cannot recover is never
    // told it will.
    for (const store of ["routing", "providers"] as const) {
      expect(formatStoreFailureNotice({ store, error: "x", retries: true })).toContain(
        "retries by itself",
      );
      const stuck = formatStoreFailureNotice({ store, error: "x", retries: false });
      expect(stuck).toContain("until the gateway restarts");
      expect(stuck).not.toContain("retries by itself");
    }
  });

  it("writes one notice per store per process, and a second store speaks for itself", async () => {
    const { append, unsub } = harness();

    emitStoreOpenFailure({ store: "providers", error: "locked", retries: false });
    emitStoreOpenFailure({ store: "routing", error: "locked", retries: true });
    await Promise.resolve();

    expect(append).toHaveBeenCalledTimes(2);
    const [first, second] = append.mock.calls.map((call) => call[0]);
    expect(first.idempotencyKey).toBe("store-open-failed:providers:1700000000000");
    expect(second.idempotencyKey).toBe("store-open-failed:routing:1700000000000");
    expect(first.rollupKey).toBe("store-open:providers");
    expect(second.rollupKey).toBe("store-open:routing");
    // A repeated open inside the same boot is the same news, so it carries the
    // same key and the entry writer collapses it.
    emitStoreOpenFailure({ store: "providers", error: "locked", retries: false });
    await Promise.resolve();
    expect(append.mock.calls[2]?.[0]?.idempotencyKey).toBe(first.idempotencyKey);
    unsub();
  });

  it("carries what the operator is running on in the entry's own data", async () => {
    const { append, unsub } = harness();
    emitStoreOpenFailure({ store: "providers", error: "locked", retries: false });
    await Promise.resolve();
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      type: "system-notice",
      severity: "error",
      data: { source: "store-open", store: "providers", servingFrom: "openclaw.json", retries: false },
    });
    unsub();
  });

  it("keeps booting when the notice itself throws", async () => {
    const append = vi.fn().mockImplementation(() => {
      throw new Error("session store is gone too");
    });
    const unsub = installStoreFailureNotices({
      append: append as never,
      resolveSessionKey: () => "agent:main:main",
    });
    expect(() =>
      emitStoreOpenFailure({ store: "routing", error: "locked", retries: true }),
    ).not.toThrow();
    unsub();
  });

  it("stops listening once disposed", async () => {
    const { append, unsub } = harness();
    unsub();
    emitStoreOpenFailure({ store: "routing", error: "locked", retries: true });
    await Promise.resolve();
    expect(append).not.toHaveBeenCalled();
  });
});

describe("store written by a newer build (#560)", () => {
  it("does not claim a fallback, because this store is being read", () => {
    // The failed-open notice names what the instance serves INSTEAD. Nothing is
    // served instead here: the store opened and every migration block was
    // skipped. Reusing that wording would be false about the only part the
    // operator can check.
    const text = formatStoreSchemaUnknownNotice({
      store: "providers",
      recorded: "3",
      expected: 2,
      readable: true,
    });
    expect(text).not.toContain("openclaw.json");
    expect(text).not.toContain("could not be opened");
    expect(text).toContain("being read anyway");
  });

  it("separates a newer version from one it cannot read at all", () => {
    // `Number(JSON.parse(...))` yields NaN for a corrupt value, and `NaN < N` is
    // false, so a corrupt version skips every block in exactly the same silence
    // as a newer one. Saying "newer" on that evidence would be a guess.
    const newer = formatStoreSchemaUnknownNotice({
      store: "routing",
      recorded: "3",
      expected: 2,
      readable: true,
    });
    const corrupt = formatStoreSchemaUnknownNotice({
      store: "routing",
      recorded: '"banana"',
      expected: 2,
      readable: false,
    });
    expect(newer).toContain("records schema version 3");
    expect(corrupt).toContain("not a number this build can read");
    expect(corrupt).not.toContain("records schema version");
    expect(newer).not.toBe(corrupt);
  });

  it("names each store rather than describing a store in general", () => {
    const providers = formatStoreSchemaUnknownNotice({
      store: "providers",
      recorded: "3",
      expected: 2,
      readable: true,
    });
    const routing = formatStoreSchemaUnknownNotice({
      store: "routing",
      recorded: "3",
      expected: 2,
      readable: true,
    });
    expect(providers).toContain("provider store");
    expect(routing).toContain("routing store");
    expect(providers).not.toBe(routing);
  });

  it("writes the notice and carries the recorded value in the entry's data", async () => {
    const { append, unsub } = harness();
    emitStoreSchemaUnknown({
      store: "providers",
      recorded: "3",
      expected: 2,
      readable: true,
    });
    await Promise.resolve();
    expect(append).toHaveBeenCalledTimes(1);
    const entry = append.mock.calls[0]![0] as {
      data?: Record<string, unknown>;
      rollupKey?: string;
    };
    expect(entry.data).toMatchObject({
      source: "store-schema",
      store: "providers",
      recorded: "3",
      expected: 2,
      readable: true,
    });
    expect(entry.rollupKey).toBe("store-schema:providers");
    unsub();
  });

  it("keeps the two subjects apart, so one does not silence the other", async () => {
    // Same process, both conditions: they are different facts about different
    // stores and the operator needs both, so they must not share a rollup key.
    const { append, unsub } = harness();
    emitStoreOpenFailure({ store: "routing", error: "disk gone", retries: true });
    emitStoreSchemaUnknown({ store: "providers", recorded: "3", expected: 2, readable: true });
    await Promise.resolve();
    expect(append).toHaveBeenCalledTimes(2);
    const keys = append.mock.calls.map((c) => (c[0] as { rollupKey?: string }).rollupKey);
    expect(new Set(keys).size).toBe(2);
    unsub();
  });

  it("still disposes both subscriptions", async () => {
    const { append, unsub } = harness();
    unsub();
    emitStoreSchemaUnknown({ store: "routing", recorded: "9", expected: 2, readable: true });
    emitStoreOpenFailure({ store: "routing", error: "x", retries: false });
    await Promise.resolve();
    expect(append).not.toHaveBeenCalled();
  });
});

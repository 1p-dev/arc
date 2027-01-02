import { describe, expect, it, vi } from "vitest";
import type { ProviderAuth } from "./provider-usage.auth.js";
import {
  PROVIDER_USAGE_POLICIES,
  ProviderUsageOrchestrator,
  resolveProviderUsagePolicy,
  ROUTER_VENDOR_ACCOUNT_USAGE_POLICY,
  type ProviderUsageInvalidationTarget,
} from "./provider-usage.orchestrator.js";
import type { ProviderUsageSnapshot } from "./provider-usage.types.js";

const minute = 60_000;
const start = Date.UTC(2026, 7, 8, 12, 0, 0);

function anthropic(profileId: string): ProviderAuth {
  return { provider: "anthropic", profileId, token: profileId };
}

function replaceCredential(auth: ProviderAuth): ProviderAuth {
  const replacement = auth.profileId?.toUpperCase() ?? "";
  return { ...auth, token: replacement }; // secret-scan-ok -- synthetic rotation fixture
}

function snapshot(auth: ProviderAuth, usedPercent: number): ProviderUsageSnapshot {
  return {
    provider: auth.provider,
    displayName: auth.provider,
    profileId: auth.profileId,
    accountId: auth.accountId,
    windows: [{ label: "Current", usedPercent }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("ProviderUsageOrchestrator", () => {
  it("peeks at what it holds without reading, and is warm for each provider a finished load covered", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    expect(orchestrator.peek(start)).toEqual({ warmProviders: [], providers: [] });
    const auth = anthropic("anthropic:a");
    const read = vi.fn(async () => snapshot(auth, 30));
    await orchestrator.load({ auths: [auth], now: start, read });
    const held = orchestrator.peek(start + minute);
    expect(held.warmProviders).toEqual(["anthropic"]);
    expect(held.providers).toEqual([
      expect.objectContaining({ profileId: "anthropic:a", windows: [{ label: "Current", usedPercent: 30 }] }),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    orchestrator.peek(start + 60 * minute);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads an account anew after Arc changed its usage, past its floor and behind a read already on its way", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:a");
    const other = anthropic("anthropic:b");
    await orchestrator.load({ auths: [auth, other], now: start, read: async (entry) => snapshot(entry, 100) });

    // A scheduled read is out, from before the change.
    const old = deferred<ProviderUsageSnapshot>();
    const due = start + 10 * minute;
    await orchestrator.load({ auths: [auth], now: due, read: () => old.promise });
    orchestrator.requestReread({ profileId: "anthropic:a" });
    const read = vi.fn(async (entry: ProviderAuth) => snapshot(entry, 0));
    const loading = orchestrator.load({ auths: [auth, other], now: due + 1, read });
    old.resolve(snapshot(auth, 100));
    const own = (await loading).providers.find((entry) => entry.profileId === "anthropic:a");
    expect(own).toMatchObject({ windows: [{ usedPercent: 0 }], stale: false });
    expect(read.mock.calls.filter(([entry]) => entry.profileId === "anthropic:a")).toHaveLength(1);

    // Once only: the floor holds again.
    await orchestrator.load({ auths: [auth], now: due + 2, read });
    expect(read.mock.calls.filter(([entry]) => entry.profileId === "anthropic:a")).toHaveLength(1);
  });

  it("does not mark a provider warm when loaded accounts have empty tokens, and warms it once a token is present", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const signedOut: ProviderAuth = { provider: "anthropic", profileId: "anthropic:a", token: "" };
    const read = vi.fn(async (auth: ProviderAuth) =>
      auth.token
        ? snapshot(auth, 30)
        : {
            provider: auth.provider,
            displayName: auth.provider,
            profileId: auth.profileId,
            windows: [],
            error: "Sign-in unavailable",
          },
    );

    await orchestrator.load({ auths: [signedOut], now: start, read });
    expect(orchestrator.peek(start + minute).warmProviders).toEqual([]);

    const signedIn: ProviderAuth = { ...signedOut, token: "fresh-token" };
    await orchestrator.load({ auths: [signedIn], now: start + minute, read });
    expect(orchestrator.peek(start + 2 * minute).warmProviders).toEqual(["anthropic"]);
  });

  it("marks a provider warm when a sibling account of the same provider has a token", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const empty: ProviderAuth = { provider: "anthropic", profileId: "anthropic:empty", token: "" };
    const active = anthropic("anthropic:active");
    const read = vi.fn(async (auth: ProviderAuth) =>
      auth.token
        ? snapshot(auth, 20)
        : {
            provider: auth.provider,
            displayName: auth.provider,
            profileId: auth.profileId,
            windows: [],
            error: "Sign-in unavailable",
          },
    );

    await orchestrator.load({ auths: [empty, active], now: start, read });
    expect(orchestrator.peek(start + minute).warmProviders).toEqual(["anthropic"]);
  });

  it.each(["kimi", "moonshot"] as const)("uses a five-minute, single-flight policy for %s", (provider) => {
    expect(PROVIDER_USAGE_POLICIES[provider]).toEqual({
      enabled: true,
      scheduled: true,
      concurrency: 1,
      minimumIntervalMs: 5 * minute,
      normalIntervalMs: 5 * minute,
      rateLimitBackoffMs: 5 * minute,
    });
  });

  // A background refresh is not awaited by `load` once an account has any
  // observation, so let the in-flight read settle before reading state back.
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it("comes back quickly while a new account has never produced a reading", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:new");
    // A just-connected account whose reader needs data that has not landed yet.
    const read = vi.fn(async () => ({
      ...snapshot(auth, 0),
      windows: [],
      error: "account not ready",
    }));

    const first = await orchestrator.load({ auths: [auth], now: start, read });
    expect(first.providers[0]).toMatchObject({ stale: true });
    // Not the five-minute anthropic floor: the operator just connected this.
    expect(first.providers[0]?.nextRefreshAt).toBe(start + 15_000);

    await orchestrator.load({ auths: [auth], now: start + 15_000, read });
    await settle();
    const second = await orchestrator.load({ auths: [auth], now: start + 15_000, read });
    expect(second.providers[0]?.nextRefreshAt).toBe(start + 30_000);

    await orchestrator.load({ auths: [auth], now: start + 30_000, read });
    await settle();
    const third = await orchestrator.load({ auths: [auth], now: start + 30_000, read });

    // Budget spent: fall back to the provider floor so this cannot become a loop.
    expect(read).toHaveBeenCalledTimes(3);
    expect(third.providers[0]?.nextRefreshAt).toBe(start + 30_000 + 5 * minute);
  });

  it("uses the normal floor once an account has ever succeeded", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:established");
    let fail = false;
    const read = vi.fn(async () =>
      fail ? { ...snapshot(auth, 0), windows: [], error: "transient" } : snapshot(auth, 10),
    );

    await orchestrator.load({ auths: [auth], now: start, read });
    fail = true;
    const after = await orchestrator.load({
      auths: [auth],
      now: start + 11 * minute,
      read,
      force: true,
    });

    // A working account that hiccups is not a first read, so no fast retry.
    expect(after.providers[0]?.nextRefreshAt).toBe(start + 11 * minute + 5 * minute);
  });

  it("lets a provider-supplied retryAt outlast the fast first-read retry", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:backoff");
    const retryAt = start + 42 * minute;
    const read = vi.fn(async () => ({
      ...snapshot(auth, 0),
      windows: [],
      error: "slow down",
      refreshIssue: { message: "slow down", observedAt: start, retryAt },
    }));

    const summary = await orchestrator.load({ auths: [auth], now: start, read });

    expect(summary.providers[0]?.nextRefreshAt).toBe(retryAt);
  });

  it("keeps same-provider accounts separate", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const first = anthropic("anthropic:first");
    const second = anthropic("anthropic:second");
    const read = vi.fn(async (auth: ProviderAuth) => snapshot(auth, auth.profileId === first.profileId ? 10 : 80));

    const summary = await orchestrator.load({ auths: [first, second], now: start, read });

    expect(read).toHaveBeenCalledTimes(2);
    expect(summary.providers.map((provider) => [provider.profileId, provider.windows[0]?.usedPercent])).toEqual([
      ["anthropic:first", 10],
      ["anthropic:second", 80],
    ]);
  });

  it("isolates one account failure from successful sibling accounts", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const first = anthropic("anthropic:first");
    const second = anthropic("anthropic:second");
    const read = vi.fn(async (auth: ProviderAuth) => {
      if (auth.profileId === first.profileId) {
        throw new Error("account unavailable");
      }
      return snapshot(auth, 30);
    });

    const summary = await orchestrator.load({ auths: [first, second], now: start, read });

    expect(summary.providers).toHaveLength(2);
    expect(summary.providers[0]).toMatchObject({
      profileId: first.profileId,
      error: "account unavailable",
      stale: true,
    });
    expect(summary.providers[1]).toMatchObject({
      profileId: second.profileId,
      windows: [{ usedPercent: 30 }],
      stale: false,
    });
  });

  it("uses provider and account id when no profile id exists", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auths: ProviderAuth[] = [
      { provider: "openai-codex", accountId: "one", token: "token-one" },
      { provider: "openai-codex", accountId: "two", token: "token-two" },
    ];
    const read = vi.fn(async (auth: ProviderAuth) => snapshot(auth, auth.accountId === "one" ? 1 : 2));

    const summary = await orchestrator.load({ auths, now: start, read });

    expect(read).toHaveBeenCalledTimes(2);
    expect(summary.providers.map((provider) => provider.accountId)).toEqual(["one", "two"]);
  });

  it("coalesces concurrent requests for one account", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    const pending = deferred<ProviderUsageSnapshot>();
    const read = vi.fn(async () => await pending.promise);

    const first = orchestrator.load({ auths: [auth], now: start, read });
    const second = orchestrator.load({ auths: [auth], now: start, read });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    pending.resolve(snapshot(auth, 25));
    const [firstSummary, secondSummary] = await Promise.all([first, second]);
    expect(firstSummary.providers[0]?.windows[0]?.usedPercent).toBe(25);
    expect(secondSummary.providers[0]?.windows[0]?.usedPercent).toBe(25);
  });

  // `force` used to mark the projection stale and nothing else, so the header's
  // refresh button could only ever redraw the same numbers. It now clears the
  // floors WE chose, because the operator pressing it is the one who carries
  // the cost of asking. The three tests below fence what it must NOT clear.
  it("lets the operator's manual refresh clear the floor we chose", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    let percent = 25;
    const read = vi.fn(async () => snapshot(auth, percent));
    await orchestrator.load({ auths: [auth], now: start, read });
    percent = 40;

    const forced = await orchestrator.load({
      auths: [auth],
      now: start + minute,
      force: true,
      read,
    });

    // Four minutes inside the ten-minute cadence, and it still went and asked.
    expect(read).toHaveBeenCalledTimes(2);
    expect(forced.providers[0]).toMatchObject({
      stale: false,
      lastSuccessAt: start + minute,
      windows: [{ label: "Current", usedPercent: 40 }],
    });
  });

  it("still leaves a provider that asked to be left alone alone", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:backoff");
    const retryAt = start + 42 * minute;
    const read = vi.fn(async () => ({
      ...snapshot(auth, 0),
      windows: [],
      error: "slow down",
      refreshIssue: { message: "slow down", observedAt: start, retryAt },
    }));
    await orchestrator.load({ auths: [auth], now: start, read });

    const forced = await orchestrator.load({
      auths: [auth],
      now: start + minute,
      force: true,
      read,
    });

    // The operator can waive our caution. They cannot waive the provider's
    // Retry-After on the provider's behalf -- that is how an account gets
    // penalised for ignoring a limit it was told about.
    expect(read).toHaveBeenCalledTimes(1);
    expect(forced.providers[0]?.nextRefreshAt).toBe(retryAt);
  });

  it("rate-limits the override itself, so a held-down button is not a request loop", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    const read = vi.fn(async () => snapshot(auth, 25));
    await orchestrator.load({ auths: [auth], now: start, read });

    await orchestrator.load({ auths: [auth], now: start + minute, force: true, read });
    await orchestrator.load({ auths: [auth], now: start + minute + 5_000, force: true, read });
    await orchestrator.load({ auths: [auth], now: start + minute + 20_000, force: true, read });

    // Three presses in twenty seconds, one extra request.
    expect(read).toHaveBeenCalledTimes(2);

    const later = await orchestrator.load({
      auths: [auth],
      now: start + 2 * minute,
      force: true,
      read,
    });

    expect(read).toHaveBeenCalledTimes(3);
    expect(later.providers[0]?.lastSuccessAt).toBe(start + 2 * minute);
  });

  it("keeps climbing the rate-limit ladder across a forced retry", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:limited");
    const read = vi.fn(async () => ({
      ...snapshot(auth, 0),
      windows: [],
      error: "HTTP 429: slow down",
    }));
    await orchestrator.load({ auths: [auth], now: start, read });

    const forced = await orchestrator.load({
      auths: [auth],
      now: start + minute,
      force: true,
      read,
    });

    // Second failure, so 15m doubles to 30m from the forced attempt. Resetting
    // the count on every press would pin an account being throttled at the
    // bottom rung for as long as the operator kept pressing.
    expect(read).toHaveBeenCalledTimes(2);
    expect(forced.providers[0]?.nextRefreshAt).toBe(start + minute + 30 * minute);
  });

  it("lets a replaced credential bypass the old credential's floor once", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    const renewed = replaceCredential(auth);
    const read = vi.fn(async (current: ProviderAuth): Promise<ProviderUsageSnapshot> => {
      if (current.token === auth.token) {
        return {
          ...snapshot(current, 0),
          windows: [],
          error: "Signed out",
          issue: {
            reason: "auth",
            severity: "error",
            title: "Sign-in expired",
            message: "Reconnect this account.",
            action: "reconnect",
            actionLabel: "Reconnect",
            attention: true,
          },
        };
      }
      return snapshot(current, 35);
    });
    await orchestrator.load({ auths: [auth], now: start, read });

    const refreshed = await orchestrator.load({
      auths: [renewed],
      now: start + minute,
      read,
    });

    expect(read).toHaveBeenCalledTimes(2);
    expect(refreshed.providers[0]).toMatchObject({
      stale: false,
      lastSuccessAt: start + minute,
      windows: [{ usedPercent: 35 }],
    });

    // Once, not a standing licence: an ordinary load a minute later is back
    // under the new credential's own floor. (Probed without `force`, which is
    // now a licence of its own -- see the manual-refresh tests above.)
    const settled = await orchestrator.load({
      auths: [renewed],
      now: start + 2 * minute,
      read,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(settled.providers[0]).toMatchObject({
      stale: false,
      nextRefreshAt: start + 11 * minute,
    });
  });

  it("serializes a replacement check behind the obsolete in-flight request", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    const renewed = replaceCredential(auth);
    const obsolete = deferred<ProviderUsageSnapshot>();
    const read = vi
      .fn<(auth: ProviderAuth) => Promise<ProviderUsageSnapshot>>()
      .mockImplementationOnce(async () => await obsolete.promise)
      .mockResolvedValueOnce(snapshot(renewed, 40));
    void orchestrator.load({ auths: [auth], now: start, read });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    const replacement = orchestrator.load({
      auths: [renewed],
      now: start + minute,
      force: true,
      read,
    });
    expect(read).toHaveBeenCalledTimes(1);
    obsolete.resolve(snapshot(auth, 5));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    await expect(replacement).resolves.toMatchObject({
      providers: [{ stale: false, windows: [{ usedPercent: 40 }] }],
    });
  });

  it("projects an account rename immediately without refreshing usage", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = { ...anthropic("anthropic:one"), displayName: "Old name" };
    const read = vi.fn(async () => ({ ...snapshot(auth, 25), accountLabel: auth.displayName }));
    await orchestrator.load({ auths: [auth], now: start, read });
    orchestrator.invalidate({ profileId: auth.profileId });

    const renamed = await orchestrator.load({
      auths: [{ ...auth, displayName: "New name" }],
      now: start + minute,
      read,
    });

    expect(read).toHaveBeenCalledTimes(1);
    expect(renamed.providers[0]).toMatchObject({
      accountLabel: "New name",
      windows: [{ usedPercent: 25 }],
      stale: true,
    });
  });

  it("applies Anthropic first-429 backoff and provider retry timing", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    const providerRetryAt = start + 20 * minute;
    const read = vi.fn(
      async (): Promise<ProviderUsageSnapshot> => ({
        provider: "anthropic",
        displayName: "Anthropic",
        profileId: auth.profileId,
        windows: [],
        error: "HTTP 429",
        refreshIssue: {
          message: "HTTP 429",
          observedAt: start,
          retryAt: providerRetryAt,
        },
      }),
    );

    const summary = await orchestrator.load({ auths: [auth], now: start, read });

    expect(summary.providers[0]).toMatchObject({
      observedAt: start,
      nextRefreshAt: providerRetryAt,
      stale: true,
      refreshIssue: { message: "HTTP 429", retryAt: providerRetryAt },
    });
  });

  it("retains the last successful snapshot after a refresh error", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = {
      provider: "openai-codex",
      profileId: "openai-codex:one",
      token: "token",
    } as const;
    const read = vi
      .fn<(auth: ProviderAuth) => Promise<ProviderUsageSnapshot>>()
      .mockResolvedValueOnce(snapshot(auth, 40))
      .mockResolvedValueOnce({
        provider: "openai-codex",
        displayName: "OpenAI Codex",
        profileId: auth.profileId,
        windows: [],
        error: "HTTP 503",
      });
    await orchestrator.load({ auths: [auth], now: start, read });

    const stale = await orchestrator.load({
      auths: [auth],
      now: start + 2 * minute,
      force: true,
      read,
    });

    expect(stale.providers[0]).toMatchObject({
      windows: [{ usedPercent: 40 }],
      observedAt: start + 2 * minute,
      lastSuccessAt: start,
      stale: true,
      refreshIssue: { message: "HTTP 503", observedAt: start + 2 * minute },
    });
    expect(stale.updatedAt).toBe(start);
  });

  it("uses the conservative one-request Anthropic concurrency policy", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auths = [anthropic("anthropic:one"), anthropic("anthropic:two")];
    const releases: Array<() => void> = [];
    let active = 0;
    let maximum = 0;
    const read = vi.fn(async (auth: ProviderAuth) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return snapshot(auth, 10);
    });

    const loading = orchestrator.load({ auths, now: start, read });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    expect(maximum).toBe(1);
    releases.shift()?.();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    while (releases.length > 0) {
      releases.shift()?.();
    }
    await loading;

    expect(maximum).toBe(1);
  });

  it("never calls the Gemini usage reader", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const read = vi.fn(async (auth: ProviderAuth) => snapshot(auth, 10));

    const summary = await orchestrator.load({
      auths: [{ provider: "google-gemini-cli", profileId: "gemini:one", token: "token" }],
      now: start,
      read,
    });

    expect(read).not.toHaveBeenCalled();
    expect(summary).toEqual({ updatedAt: start, providers: [] });
  });

  it("generation-invalidates a targeted in-flight result without breaking its floor", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:one");
    const first = deferred<ProviderUsageSnapshot>();
    const read = vi
      .fn<(auth: ProviderAuth) => Promise<ProviderUsageSnapshot>>()
      .mockImplementationOnce(async () => await first.promise)
      .mockResolvedValueOnce(snapshot(auth, 90));
    const staleRequest = orchestrator.load({ auths: [auth], now: start, read });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const target: ProviderUsageInvalidationTarget = { profileId: auth.profileId };
    orchestrator.invalidate(target);

    const heldRequest = orchestrator.load({
      auths: [auth],
      now: start + minute,
      force: true,
      read,
    });
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve(snapshot(auth, 5));
    const [, held] = await Promise.all([staleRequest, heldRequest]);
    expect(held.providers[0]).toMatchObject({ stale: true, nextRefreshAt: start + 5 * minute });

    const fresh = await orchestrator.load({
      auths: [auth],
      now: start + 5 * minute,
      force: true,
      read,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(fresh.providers[0]?.windows[0]?.usedPercent).toBe(90);
  });

  it("fires onCommit only for accepted current-generation observations and skips obsolete responses", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const firstAuth = anthropic("anthropic:one");
    const renewedAuth = { ...firstAuth, token: "renewed-token" };
    const obsolete = deferred<ProviderUsageSnapshot>();
    const committed: Array<{ usedPercent: number | undefined; token: string }> = [];
    const read = vi
      .fn<(auth: ProviderAuth) => Promise<ProviderUsageSnapshot>>()
      .mockImplementationOnce(async () => await obsolete.promise)
      .mockResolvedValueOnce(snapshot(renewedAuth, 40));
    const onCommit = vi.fn((snap: ProviderUsageSnapshot, auth: ProviderAuth) => {
      committed.push({ usedPercent: snap.windows[0]?.usedPercent, token: auth.token });
    });

    const staleLoad = orchestrator.load({ auths: [firstAuth], now: start, read, onCommit });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));

    const renewedLoad = orchestrator.load({
      auths: [renewedAuth],
      now: start + minute,
      force: true,
      read,
      onCommit,
    });
    obsolete.resolve(snapshot(firstAuth, 5));
    await Promise.all([staleLoad, renewedLoad]);

    expect(committed).toEqual([{ usedPercent: 40, token: "renewed-token" }]);
  });

  it("awaits a due refresh when awaitRefresh is true without bypassing floors or rate-limit backoffs", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:paused");
    const pendingSecond = deferred<ProviderUsageSnapshot>();
    const read = vi
      .fn<(entry: ProviderAuth) => Promise<ProviderUsageSnapshot>>()
      .mockResolvedValueOnce(snapshot(auth, 100))
      .mockImplementationOnce(async () => await pendingSecond.promise)
      .mockResolvedValueOnce({
        ...snapshot(auth, 100),
        windows: [],
        error: "HTTP 429: Too Many Requests",
        refreshIssue: { message: "HTTP 429: Too Many Requests", observedAt: start + 20 * minute },
      })
      .mockResolvedValueOnce(snapshot(auth, 15));

    // Initial observation at start -> nextRefreshAt = start + 10m.
    const first = await orchestrator.load({ auths: [auth], now: start, read, awaitRefresh: true });
    expect(first.providers[0]).toMatchObject({
      stale: false,
      lastSuccessAt: start,
      nextRefreshAt: start + 10 * minute,
      windows: [{ usedPercent: 100 }],
    });
    expect(read).toHaveBeenCalledTimes(1);

    // Inside the 10-minute normal interval: awaitRefresh does NOT bypass the floor.
    const held = await orchestrator.load({ auths: [auth], now: start + 5 * minute, read, awaitRefresh: true });
    expect(read).toHaveBeenCalledTimes(1);
    expect(held.providers[0]).toMatchObject({ stale: false, lastSuccessAt: start, windows: [{ usedPercent: 100 }] });

    // Once due (10m): awaitRefresh awaits the due fetch and returns the fresh non-stale reading.
    const dueLoad = orchestrator.load({ auths: [auth], now: start + 10 * minute, read, awaitRefresh: true });
    // A concurrent caller joins the exact same in-flight fetch without starting a second request.
    const joinedLoad = orchestrator.load({ auths: [auth], now: start + 10 * minute, read, awaitRefresh: true });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    pendingSecond.resolve(snapshot(auth, 20));
    const [second, joined] = await Promise.all([dueLoad, joinedLoad]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(second.providers[0]).toMatchObject({
      stale: false,
      refreshing: false,
      lastSuccessAt: start + 10 * minute,
      nextRefreshAt: start + 20 * minute,
      windows: [{ usedPercent: 20 }],
    });
    expect(joined.providers[0]).toMatchObject({ stale: false, windows: [{ usedPercent: 20 }] });

    // Rate-limited refresh at 20m -> Anthropic 15m backoff (nextRefreshAt = 35m), never bypassed by awaitRefresh.
    const rateLimited = await orchestrator.load({ auths: [auth], now: start + 20 * minute, read, awaitRefresh: true });
    expect(read).toHaveBeenCalledTimes(3);
    expect(rateLimited.providers[0]).toMatchObject({
      stale: true,
      nextRefreshAt: start + 35 * minute,
      refreshIssue: expect.objectContaining({ message: "HTTP 429: Too Many Requests" }),
    });
    await orchestrator.load({ auths: [auth], now: start + 34 * minute, read, awaitRefresh: true });
    expect(read).toHaveBeenCalledTimes(3);

    // At 35m backoff expires -> reads again cleanly.
    const recovered = await orchestrator.load({ auths: [auth], now: start + 35 * minute, read, awaitRefresh: true });
    expect(read).toHaveBeenCalledTimes(4);
    expect(recovered.providers[0]).toMatchObject({
      stale: false,
      lastSuccessAt: start + 35 * minute,
      windows: [{ usedPercent: 15 }],
    });
  });

  it("resolves direct, virtual, and default usage policies consistently", () => {
    expect(resolveProviderUsagePolicy("anthropic")).toBe(PROVIDER_USAGE_POLICIES.anthropic);
    expect(resolveProviderUsagePolicy("anthropic", true)).toBe(ROUTER_VENDOR_ACCOUNT_USAGE_POLICY);
    expect(resolveProviderUsagePolicy("player-one-trial")).toMatchObject({
      enabled: true,
      scheduled: true,
      minimumIntervalMs: 5 * minute,
      normalIntervalMs: 5 * minute,
      rateLimitBackoffMs: 5 * minute,
    });
  });

  it("peekBlockedProfile reports active floors, backoffs, Retry-After, and in-flight reads", async () => {
    const orchestrator = new ProviderUsageOrchestrator();
    const auth = anthropic("anthropic:paused");
    const pending = deferred<ProviderUsageSnapshot>();
    const retryAt = start + 45 * minute;
    const read = vi
      .fn<(entry: ProviderAuth) => Promise<ProviderUsageSnapshot>>()
      .mockImplementationOnce(async () => await pending.promise)
      .mockResolvedValueOnce({
        ...snapshot(auth, 100),
        windows: [],
        error: "HTTP 429: Too Many Requests",
        refreshIssue: { message: "HTTP 429: Too Many Requests", observedAt: start + 10 * minute, retryAt },
      });

    expect(orchestrator.peekBlockedProfile("anthropic:paused", start)).toBeUndefined();

    // In-flight first load blocks until settled.
    const first = orchestrator.load({ auths: [auth], now: start, read, awaitRefresh: true });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(orchestrator.peekBlockedProfile("anthropic:paused", start + 1_000)?.refreshing).toBe(true);
    pending.resolve(snapshot(auth, 100));
    await first;

    // Inside the 10-minute normal floor -> blocked; at 10m -> open.
    expect(orchestrator.peekBlockedProfile("anthropic:paused", start + 9 * minute)?.nextRefreshAt).toBe(
      start + 10 * minute,
    );
    expect(orchestrator.peekBlockedProfile("anthropic:paused", start + 10 * minute)).toBeUndefined();

    // After 429 with Retry-After -> blocked until Retry-After expires (unless requestReread is pending).
    await orchestrator.load({ auths: [auth], now: start + 10 * minute, read, awaitRefresh: true });
    expect(orchestrator.peekBlockedProfile("anthropic:paused", retryAt - 1_000)?.refreshIssue?.retryAt).toBe(retryAt);
    expect(orchestrator.peekBlockedProfile("anthropic:paused", retryAt)).toBeUndefined();

    orchestrator.requestReread({ profileId: "anthropic:paused" });
    expect(orchestrator.peekBlockedProfile("anthropic:paused", start + 11 * minute)).toBeUndefined();
  });
});

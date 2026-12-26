import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../agents/providers/known-providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/providers/known-providers.js")>()),
  getKnownProvider: (id: string) => (id === "example" ? { id, baseUrl: "https://api.example.test/v1" } : undefined),
}));

import type { ProviderAuth } from "./provider-usage.auth.js";
import {
  refreshLimitResets,
  requestLimitResetsRead,
  rereadLimitResets,
  resetHeldLimitResetsForTests,
  sendLimitResetCall,
  withHeldLimitResets,
} from "./provider-usage.limit-reset-reads.js";
import {
  clearProviderLimitResetsForTests,
  registerProviderLimitResets,
  type ProviderLimitResetCall,
} from "./provider-usage.limit-reset-support.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-24T12:00:00Z");
const call: ProviderLimitResetCall = {
  method: "GET",
  url: "https://api.example.test/resets",
  headers: () => ({ "User-Agent": "example" }),
};
const auth: ProviderAuth = { provider: "example", token: "token", profileId: "example:a", accountId: "one" }; // secret-scan-ok: inert fixture
const snapshot = {
  provider: "example",
  displayName: "Example",
  profileId: "example:a",
  windows: [{ label: "Week", usedPercent: 100 }],
};
const fetchMock = (answer: () => Response | Promise<Response>) =>
  vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => await answer());

/** One usage load's worth: start what is due, and let it finish. */
async function load(fetchFn: ReturnType<typeof fetchMock>, now: number, account = auth) {
  await refreshLimitResets({ auths: [account], fetchFn: fetchFn as unknown as typeof fetch, now });
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  registerProviderLimitResets("example", {
    calls: [call],
    read: {
      call,
      parse: (body, now) => ({
        count: (body as { count: number }).count,
        use: "link",
        resets: [{ id: "r1", left: 1, refills: ["Week", "Other"], usableNow: true }],
        readAt: now,
      }),
    },
  });
});

afterEach(() => {
  resetHeldLimitResetsForTests();
  clearProviderLimitResetsForTests();
});

describe("the read of an account's limit resets", () => {
  it("is its own request with the account's sign-in, and names only windows the account has", async () => {
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW);
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([call.url]);
    expect(fetchFn.mock.calls[0]?.[1]?.headers).toEqual({ "User-Agent": "example", Authorization: "Bearer token" });
    expect(withHeldLimitResets(snapshot)).toEqual({
      ...snapshot,
      limitResets: {
        count: 1,
        use: "link",
        resets: [{ id: "r1", left: 1, refills: ["Week"], usableNow: true }],
        readAt: NOW,
      },
    });
  });

  it("is made hourly, sooner when the operator refreshes, and not twice in a minute", async () => {
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW);
    await load(fetchFn, NOW + 59 * MINUTE);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await load(fetchFn, NOW + 60 * MINUTE);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    requestLimitResetsRead();
    await load(fetchFn, NOW + 60 * MINUTE + 30_000);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    requestLimitResetsRead();
    await load(fetchFn, NOW + 62 * MINUTE);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("stops after too many requests, also for a refresh by hand", async () => {
    const fetchFn = fetchMock(() => new Response("{}", { status: 429 }));
    await load(fetchFn, NOW);
    requestLimitResetsRead();
    await load(fetchFn, NOW + 5 * 60 * MINUTE);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await load(fetchFn, NOW + 6 * 60 * MINUTE);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("keeps the last answer when it fails, and never touches the usage figures", async () => {
    let answer: () => Response = () => Response.json({ count: 2 });
    const fetchFn = fetchMock(() => answer());
    await load(fetchFn, NOW);
    for (const [hour, broken] of [
      () => new Response("{}", { status: 500 }),
      () => {
        throw new TypeError("fetch failed");
      },
    ].entries()) {
      answer = broken;
      await load(fetchFn, NOW + (hour + 1) * 60 * MINUTE);
      const shown = withHeldLimitResets(snapshot);
      expect(shown.limitResets).toMatchObject({ count: 2, readAt: NOW });
      expect({ ...shown, limitResets: undefined }).toEqual({ ...snapshot, limitResets: undefined });
    }
  });

  it("starts anew for another sign-in, and drops what it holds when the account may not be read", async () => {
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW);
    await load(fetchFn, NOW + 1, { ...auth, accountId: "two", account: { accountId: "one" } });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    await load(fetchFn, NOW + 2, { ...auth, token: "", readSkip: "not_used_in_arc" }); // secret-scan-ok: inert fixture
    expect(withHeldLimitResets(snapshot)).toBe(snapshot);
  });

  it("isn't made for an API key, a signed-out account or a provider whose plugin declares none", async () => {
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW, { ...auth, credentialType: "api_key" });
    await load(fetchFn, NOW, { ...auth, token: "" }); // secret-scan-ok: inert fixture
    await load(fetchFn, NOW, { ...auth, provider: "another" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is never made when it isn't a plain GET, since nobody says yes to a read", async () => {
    const post = { ...call, method: "POST" } as unknown as ProviderLimitResetCall;
    registerProviderLimitResets("example", { calls: [post], read: { call: post, parse: () => undefined } });
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("lets only the use someone said yes to go out as anything but a plain GET", async () => {
    const post: ProviderLimitResetCall = { ...call, method: "POST" };
    const withBody: ProviderLimitResetCall = { ...call, body: { program: "example" } };
    registerProviderLimitResets("example", { calls: [post, withBody] });
    const fetchFn = fetchMock(() => Response.json({}));
    const sent = { auth, fetchFn, timeoutMs: 1000 };
    expect(await sendLimitResetCall({ ...sent, call: post })).toBe("not_sent");
    expect(await sendLimitResetCall({ ...sent, call: withBody })).toBe("not_sent");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await sendLimitResetCall({ ...sent, call: post, isUse: true })).toMatchObject({ status: 200 });
  });

  it("never takes the sign-in to a host core doesn't know the provider by", async () => {
    const elsewhere = { ...call, url: "https://other.example.test/resets" };
    registerProviderLimitResets("example", { calls: [elsewhere], read: { call: elsewhere, parse: () => undefined } });
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is made at once after a reset was used, and what it held is gone until then", async () => {
    const fetchFn = fetchMock(() => Response.json({ count: 1 }));
    await load(fetchFn, NOW);
    rereadLimitResets("example:a", true);
    expect(withHeldLimitResets(snapshot)).toBe(snapshot);
    await load(fetchFn, NOW + 1000);
    expect(withHeldLimitResets(snapshot).limitResets?.readAt).toBe(NOW + 1000);
  });

  it("offers a use only where the provider's plugin declares one", () => {
    const usable = { ...snapshot, limitResets: { count: 1, use: "arc" as const, resets: [], readAt: NOW } };
    expect(withHeldLimitResets(usable).limitResets?.use).toBe("link");
    registerProviderLimitResets("example", { calls: [call], use: { call, outcome: () => "unknown" } });
    expect(withHeldLimitResets(usable).limitResets?.use).toBe("arc");
  });
});

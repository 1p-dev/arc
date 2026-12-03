import { createElement } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_STORAGE_KEY } from "@/gateway/device-identity";
import { isConfigured, loadConfig, saveConfig } from "@/gateway/settings";
import type { GatewayConfig } from "@/gateway/types";

/**
 * Two tabs, one session (#892).
 *
 * Every tab of a browser shares one Player One auth session token in localStorage,
 * and each page load refreshes it, which spends the token it presents. Two tabs
 * loading at once presented the same token, the loser was answered 401, and
 * its 401 cleared the shared config and signed every tab out.
 *
 * Each tab here is a fresh copy of the gateway store module, so it runs its own
 * load-time refresh. The copies share what tabs of one browser share and
 * nothing else: localStorage, navigator.locks and the auth server.
 */

vi.mock("@/gateway/client", () => ({
  GatewayClient: class {
    readonly connects: GatewayConfig[] = [];
    readonly connectOptions: Array<{ awaitBootstrapConfig?: () => Promise<GatewayConfig | null> } | undefined> = [];
    readonly configUpdates: GatewayConfig[] = [];
    disconnects = 0;
    snapshot = null;
    connect(
      config: GatewayConfig,
      options?: { awaitBootstrapConfig?: () => Promise<GatewayConfig | null> },
    ) {
      this.connects.push(config);
      this.connectOptions.push(options);
    }
    updateConfig(config: GatewayConfig) {
      this.configUpdates.push(config);
    }
    disconnect() {
      this.disconnects += 1;
    }
    onStatus() {
      return () => {};
    }
    on() {
      return () => {};
    }
    request() {
      return Promise.resolve(undefined);
    }
  },
}));
vi.mock("@/components/ui/sonner", () => ({ toast: { warning: () => {} } }));
vi.mock("@/monitors/instances", () => ({
  agentsMonitor: { start: () => {}, stop: () => {}, refresh: async () => {} },
}));
vi.mock("@/lib/ui-build-check", () => ({
  probeUiBuild: async () => "current",
  uiBuildKnownStale: () => false,
}));
vi.mock("@/gateway/providerChanges", () => ({ refreshProvidersAfterConfigChange: () => {} }));

const CONFIG_KEY = "oc:gateway";
const GATEWAY_URL = "wss://player-one.example.test/ws";
const LOCK = "player-one:auth-session-refresh";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 80% of a day, in minutes: when a day-long session is renewed. */
const RENEWAL_MINUTE = 1152;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function signIn(
  sidecarToken: string,
  extra?: Partial<Pick<GatewayConfig, "sidecarIssuedAtMs" | "sidecarExpiresAtMs">>,
): void {
  saveConfig({
    url: GATEWAY_URL,
    token: "",
    bootstrapToken: "bootstrap-0",
    sessionKey: "team-agent-main",
    language: "English",
    sidecarUrl: "",
    sidecarToken,
    ...extra,
  });
}

function storeDeviceToken(deviceId = "dev-1", token = "device-token-0"): void { // secret-scan-ok: test fixture
  localStorage.setItem(
    "agency-device-identity-v1",
    JSON.stringify({
      version: 1,
      deviceId,
      publicKey: "pub-key-1",
      privateKey: "priv-key-1",
      createdAtMs: Date.now(),
    }),
  );
  localStorage.setItem(
    TOKEN_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      deviceId,
      token,
      role: "operator",
      scopes: ["operator.admin"],
      updatedAtMs: Date.now(),
    }),
  );
}

interface Tab {
  connects: GatewayConfig[];
  connectOptions: Array<{ awaitBootstrapConfig?: () => Promise<GatewayConfig | null> } | undefined>;
  configUpdates: GatewayConfig[];
  disconnects: () => number;
  loaded: Promise<void>;
  /** Settles once the tab's session renewal is running. */
  renewing: Promise<unknown>;
  GatewayProvider: (typeof import("@/gateway/store"))["GatewayProvider"];
}

const openTabs: Array<Promise<() => void>> = [];

/** Load the app in a new tab: a fresh store module, whose load refreshes the session. */
async function openTab(): Promise<Tab> {
  vi.resetModules();
  const store = await import("@/gateway/store");
  const client = store.gatewayClient as unknown as {
    connects: GatewayConfig[];
    connectOptions: Array<{ awaitBootstrapConfig?: () => Promise<GatewayConfig | null> } | undefined>;
    configUpdates: GatewayConfig[];
    disconnects: number;
  };
  openTabs.push(store.sessionRenewal);
  return {
    connects: client.connects,
    connectOptions: client.connectOptions,
    configUpdates: client.configUpdates,
    disconnects: () => client.disconnects,
    loaded: store.initialConnectPromise,
    renewing: store.sessionRenewal,
    GatewayProvider: store.GatewayProvider,
  };
}

/** Somebody clicks in the tabs (they share this window, as tabs share a user). */
function use(): void {
  window.dispatchEvent(new Event("pointerdown"));
}

type Failure = "network" | number;

/**
 * The runtime's refresh route, as far as a browser can see it. A session lives
 * a day from issue. The answer is decided when a request arrives: the first to
 * present a live token spends it and gets a new one, and any later request
 * presenting it, or one presenting a lapsed token, gets 401. Answers wait while
 * the server is held (it starts held; `release()` and `hold()`), so tabs can be
 * loaded "at once".
 */
function authServer(live: string[]) {
  const expiresAt = new Map(live.map((token) => [token, Date.now() + DAY]));
  let minted = 0;
  let open!: () => void;
  let gate = new Promise<void>((resolve) => (open = resolve));
  const server = {
    presented: [] as string[],
    /** When each request arrived, in minutes since the server started. */
    minutes: [] as number[],
    failure: null as Failure | null,
    delayMs: { ok: 0, unauthorised: 20 },
    release: () => open(),
    hold: () => {
      gate = new Promise<void>((resolve) => (open = resolve));
    },
  };
  const startedAt = Date.now();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toMatch(/\/api\/auth\/refresh$/);
    const bearer = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "";
    server.presented.push(bearer);
    server.minutes.push((Date.now() - startedAt) / MINUTE);
    const failure = server.failure;
    let status = 200;
    let body: unknown = null;
    if (failure === null) {
      const live = (expiresAt.get(bearer) ?? 0) > Date.now();
      expiresAt.delete(bearer);
      if (live) {
        minted += 1;
        expiresAt.set(`session-${minted}`, Date.now() + DAY);
        body = { token: `session-${minted}`, bootstrapToken: `bootstrap-${minted}`, gatewayUrl: GATEWAY_URL, expiresInMs: DAY }; // secret-scan-ok: fake tokens
      } else {
        status = 401;
      }
    }
    await gate;
    const delay = status === 200 ? server.delayMs.ok : server.delayMs.unauthorised;
    if (delay > 0) await sleep(delay);
    if (failure === "network") throw new TypeError("Failed to fetch");
    if (failure !== null) status = failure;
    return {
      ok: status === 200,
      status,
      statusText: "",
      json: async () => body,
      text: async () => "",
    } as Response;
  });
  return server;
}

/** An exclusive, first-come Web Locks manager shared by every tab. */
function installLocks(): LockManager {
  const tails = new Map<string, Promise<void>>();
  const request = (
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<unknown>,
    maybeCallback?: LockGrantedCallback<unknown>,
  ): Promise<unknown> => {
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback!;
    const signal = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback.signal;
    const previous = tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    tails.set(name, previous.then(() => new Promise<void>((resolve) => (release = resolve))));
    return new Promise((resolve, reject) => {
      let granted = false;
      signal?.addEventListener("abort", () => {
        if (!granted) reject(new DOMException("The lock request was aborted", "AbortError"));
      });
      void previous.then(async () => {
        if (signal?.aborted) return release();
        granted = true;
        try {
          resolve(await callback({ name, mode: "exclusive" } as Lock));
        } catch (err) {
          reject(err);
        } finally {
          release();
        }
      });
    });
  };
  const locks = { request, query: async () => ({}) } as unknown as LockManager;
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  return locks;
}

function withoutLocks(): void {
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
}

beforeEach(() => {
  localStorage.clear();
  signIn("session-0");
});

afterEach(async () => {
  cleanup();
  for (const stop of openTabs.splice(0)) (await stop)();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(document, "visibilityState");
  localStorage.clear();
});

describe("two tabs loading at once", () => {
  it("refresh the session once, and both stay signed in", async () => {
    installLocks();
    const server = authServer(["session-0"]);

    const first = await openTab();
    const second = await openTab();
    server.release();
    await Promise.all([first.loaded, second.loaded]);

    expect(server.presented).toEqual(["session-0"]);
    expect(loadConfig().sidecarToken).toBe("session-1");
    expect(isConfigured()).toBe(true);
    expect(first.connects).toEqual([expect.objectContaining({ sidecarToken: "session-1", url: GATEWAY_URL })]);
    expect(second.connects).toEqual([expect.objectContaining({ sidecarToken: "session-1", url: GATEWAY_URL })]);
  });

  // Without Web Locks both tabs present the same token and one is answered
  // 401. Its answer can land before the winner has saved the new token, or
  // after; either way the loser must take the winner's token up, not sign out.
  it.each([
    { order: "after the winner saved", ok: 0, unauthorised: 20 },
    { order: "before the winner saved", ok: 300, unauthorised: 0 },
  ])("the tab that lost the race recovers when its 401 lands $order", async ({ ok, unauthorised }) => {
    withoutLocks();
    const server = authServer(["session-0"]);
    server.delayMs = { ok, unauthorised };

    const first = await openTab();
    const second = await openTab();
    server.release();
    await Promise.all([first.loaded, second.loaded]);

    expect(server.presented).toEqual(["session-0", "session-0"]);
    expect(loadConfig().sidecarToken).toBe("session-1");
    expect(isConfigured()).toBe(true);
    expect(first.connects).toEqual([expect.objectContaining({ sidecarToken: "session-1" })]);
    expect(second.connects).toEqual([expect.objectContaining({ sidecarToken: "session-1" })]);
  });
});

describe("a refresh that fails", () => {
  it.each<{ name: string; failure: Failure }>([
    { name: "the runtime cannot be reached", failure: "network" },
    { name: "the runtime answers 502", failure: 502 },
    { name: "the runtime answers 503", failure: 503 },
  ])("keeps the session when $name", async ({ failure }) => {
    installLocks();
    const server = authServer(["session-0"]);
    server.failure = failure;
    server.release();

    const tab = await openTab();
    await tab.loaded;

    expect(server.presented).toEqual(["session-0"]);
    expect(loadConfig()).toEqual(expect.objectContaining({ sidecarToken: "session-0", url: GATEWAY_URL }));
    expect(isConfigured()).toBe(true);
    expect(tab.connects).toEqual([expect.objectContaining({ sidecarToken: "session-0", url: GATEWAY_URL })]);
  });

  it("signs out once when the server has ended the session", async () => {
    installLocks();
    // session-0 is not live: it expired, or was revoked.
    const server = authServer([]);
    const writes = vi.spyOn(Storage.prototype, "setItem");

    const first = await openTab();
    const second = await openTab();
    server.release();
    await Promise.all([first.loaded, second.loaded]);

    expect(server.presented).toEqual(["session-0"]);
    expect(writes.mock.calls.filter(([key]) => key === CONFIG_KEY)).toHaveLength(1);
    expect(loadConfig()).toEqual(expect.objectContaining({ sidecarToken: "", url: "" }));
    expect(isConfigured()).toBe(false);
    expect(first.connects).toEqual([]);
    expect(second.connects).toEqual([]);
  });
});

describe("refreshSession", () => {
  it("keeps the session when a stuck sibling never lets go of the lock", async () => {
    const locks = installLocks();
    let unstick!: () => void;
    void locks.request(LOCK, () => new Promise<void>((resolve) => (unstick = resolve)));
    const server = authServer(["session-0"]);
    server.release();
    const { refreshSession } = await import("@/gateway/sessionRefresh");

    vi.useFakeTimers();
    const outcome = refreshSession("session-0");
    await vi.advanceTimersByTimeAsync(15_000);

    await expect(outcome).resolves.toEqual({
      kind: "kept",
      config: expect.objectContaining({ sidecarToken: "session-0" }),
    });
    expect(server.presented).toEqual([]);
    unstick();
  });

  it("still signs out without Web Locks once no sibling's token turns up", async () => {
    withoutLocks();
    const server = authServer([]);
    server.delayMs = { ok: 0, unauthorised: 0 };
    server.release();
    const { refreshSession } = await import("@/gateway/sessionRefresh");

    vi.useFakeTimers();
    const outcome = refreshSession("session-0");
    await vi.advanceTimersByTimeAsync(3_500);

    await expect(outcome).resolves.toEqual({ kind: "signed-out" });
    expect(server.presented).toEqual(["session-0"]);
    expect(isConfigured()).toBe(false);
  });
});

// A sliding session: an open tab that is in use renews the session before it
// lapses, so the day-long lifetime runs from the last use, not from the last
// page load. Clocks are fake here; a real day is not.
describe("a tab left open", () => {
  /** Open `count` tabs at once, as a browser restoring its tabs would. */
  async function openTogether(count: number): Promise<{ tabs: Tab[]; server: ReturnType<typeof authServer> }> {
    vi.useFakeTimers();
    installLocks();
    const server = authServer(["session-0"]);
    server.delayMs = { ok: 0, unauthorised: 0 };
    const tabs: Tab[] = [];
    for (let i = 0; i < count; i += 1) tabs.push(await openTab());
    server.release();
    await Promise.all(tabs.map((tab) => tab.loaded));
    await Promise.all(tabs.map((tab) => tab.renewing));
    return { tabs, server };
  }

  it("stays signed in past a day while it is used, and a tab opened afterwards is signed in", async () => {
    const {
      tabs: [tab],
      server,
    } = await openTogether(1);

    for (let hour = 0; hour < 30; hour += 1) {
      await vi.advanceTimersByTimeAsync(HOUR);
      use();
    }

    // The load refreshed session-0; the renewal at 80% of the day spent session-1.
    expect(server.presented).toEqual(["session-0", "session-1"]);
    expect(server.minutes[1]).toBe(RENEWAL_MINUTE);
    expect(tab.disconnects()).toBe(0);

    const later = await openTab();
    await later.loaded;
    expect(server.presented).toEqual(["session-0", "session-1", "session-2"]);
    expect(later.connects).toEqual([expect.objectContaining({ sidecarToken: "session-3" })]);
    expect(isConfigured()).toBe(true);
  });

  it("is renewed by one of two open tabs, the other taking its token up", async () => {
    const { tabs, server } = await openTogether(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    use();

    // Both tabs reach the renewal point on the same tick. Hold the answer, so
    // the second is still waiting for the lock when the first gets its token.
    server.hold();
    await vi.advanceTimersByTimeAsync(0.8 * DAY - HOUR + 1_000);
    expect(server.presented).toEqual(["session-0", "session-1"]);
    server.release();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(server.presented).toEqual(["session-0", "session-1"]);
    expect(loadConfig().sidecarToken).toBe("session-2");
    expect(tabs.map((tab) => tab.disconnects())).toEqual([0, 0]);

    // And neither renews again until 80% of the new session has passed.
    use();
    await vi.advanceTimersByTimeAsync(0.8 * DAY - 2 * MINUTE);
    expect(server.presented).toEqual(["session-0", "session-1"]);
  });

  it("lets the session lapse when nobody uses it", async () => {
    const { server } = await openTogether(1);

    await vi.advanceTimersByTimeAsync(30 * HOUR);
    expect(server.presented).toEqual(["session-0"]);

    // It lapsed a day after the load, as it always did.
    const later = await openTab();
    await later.loaded;
    expect(server.presented).toEqual(["session-0", "session-1"]);
    expect(later.connects).toEqual([]);
    expect(isConfigured()).toBe(false);
  });

  it("renews as soon as a laptop that slept past the renewal point shows the tab again", async () => {
    const { server } = await openTogether(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });

    // Asleep: the clock moved and no timer ran.
    vi.setSystemTime(Date.now() + 20 * HOUR);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);

    expect(server.presented).toEqual(["session-0", "session-1"]);
    expect(loadConfig().sidecarToken).toBe("session-2");
  });

  it("keeps the session through a renewal that fails in passing, retrying with backoff", async () => {
    const {
      tabs: [tab],
      server,
    } = await openTogether(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    use();

    server.failure = 503;
    await vi.advanceTimersByTimeAsync(0.8 * DAY - HOUR + 20 * MINUTE);
    const due = RENEWAL_MINUTE;
    expect(server.minutes.slice(1)).toEqual([due, due + 1, due + 3, due + 7, due + 15]);
    expect(loadConfig().sidecarToken).toBe("session-1");
    expect(isConfigured()).toBe(true);
    expect(tab.disconnects()).toBe(0);

    // The retries are capped at fifteen minutes apart, and the next one lands.
    server.failure = null;
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(server.minutes.at(-1)).toBe(due + 30);
    expect(loadConfig().sidecarToken).toBe("session-2");
  });

  it("signs the tab out when the server refuses the renewal", async () => {
    const {
      tabs: [tab],
      server,
    } = await openTogether(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    use();

    // Revoked from another device: the server no longer holds session-1.
    server.failure = 401;
    await vi.advanceTimersByTimeAsync(0.8 * DAY);

    expect(server.presented).toEqual(["session-0", "session-1"]);
    expect(isConfigured()).toBe(false);
    expect(tab.disconnects()).toBe(1);
  });
});

describe("parallel connect with a stored device token (T-1201)", () => {
  it("connects and renders GatewayProvider before POST /api/auth/refresh settles, then updates config in place", async () => {
    installLocks();
    const now = Date.now();
    signIn("session-0", { sidecarIssuedAtMs: now - HOUR, sidecarExpiresAtMs: now + 23 * HOUR });
    storeDeviceToken();
    const server = authServer(["session-0"]);

    // Server is still held: refresh has not answered yet.
    const tab = await openTab();
    expect(tab.connects).toEqual([expect.objectContaining({ sidecarToken: "session-0", url: GATEWAY_URL })]);
    expect(tab.configUpdates).toEqual([]);

    // GatewayProvider renders immediately instead of returning null while refresh is in flight.
    render(createElement(tab.GatewayProvider, null, createElement("div", { "data-testid": "child" }, "ready")));
    expect(screen.getByTestId("child")).toBeInTheDocument();

    server.release();
    await tab.loaded;

    expect(server.presented).toEqual(["session-0"]);
    expect(loadConfig().sidecarToken).toBe("session-1");
    expect(tab.configUpdates).toEqual([
      expect.objectContaining({ sidecarToken: "session-1", bootstrapToken: "bootstrap-1", url: GATEWAY_URL }),
    ]);
    expect(tab.disconnects()).toBe(0);
  });

  it("refreshes once across two returning tabs that both connect immediately", async () => {
    installLocks();
    const now = Date.now();
    signIn("session-0", { sidecarIssuedAtMs: now - HOUR, sidecarExpiresAtMs: now + 23 * HOUR });
    storeDeviceToken();
    const server = authServer(["session-0"]);

    const first = await openTab();
    const second = await openTab();
    // Both tabs opened their sockets immediately while the refresh is still held.
    expect(first.connects).toHaveLength(1);
    expect(second.connects).toHaveLength(1);

    server.release();
    await Promise.all([first.loaded, second.loaded]);

    // Web Lock ensures only one POST /api/auth/refresh is sent.
    expect(server.presented).toEqual(["session-0"]);
    expect(loadConfig().sidecarToken).toBe("session-1");
    expect(first.configUpdates).toEqual([expect.objectContaining({ sidecarToken: "session-1" })]);
    expect(second.configUpdates).toEqual([expect.objectContaining({ sidecarToken: "session-1" })]);
    expect(first.disconnects()).toBe(0);
    expect(second.disconnects()).toBe(0);
  });

  it("disconnects both tabs and signs out once when the parallel refresh returns 401", async () => {
    installLocks();
    const now = Date.now();
    signIn("session-0", { sidecarIssuedAtMs: now - HOUR, sidecarExpiresAtMs: now + 23 * HOUR });
    storeDeviceToken();
    const identityBefore = localStorage.getItem("agency-device-identity-v1");
    expect(identityBefore).not.toBeNull();
    const server = authServer([]); // session-0 was revoked server-side
    const writes = vi.spyOn(Storage.prototype, "setItem");

    const first = await openTab();
    const second = await openTab();
    server.release();
    await Promise.all([first.loaded, second.loaded]);

    expect(server.presented).toEqual(["session-0"]);
    expect(writes.mock.calls.filter(([key]) => key === CONFIG_KEY)).toHaveLength(1);
    expect(loadConfig()).toEqual(
      expect.objectContaining({ sidecarToken: "", bootstrapToken: "", url: "" }),
    );
    expect(isConfigured()).toBe(false);
    // Definitive 401 drops the stale device token so re-sign-in uses its fresh
    // bootstrap token, while preserving the device identity keypair so the
    // existing pairing is reused rather than orphaned.
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem("agency-device-identity-v1")).toBe(identityBefore);
    expect(first.disconnects()).toBe(1);
    expect(second.disconnects()).toBe(1);
    await expect(first.connectOptions[0]?.awaitBootstrapConfig?.()).resolves.toBeNull();
  });

  it("waits for refresh and never connects when the stored session is already past sidecarExpiresAtMs", async () => {
    installLocks();
    const now = Date.now();
    signIn("session-0", { sidecarIssuedAtMs: now - 25 * HOUR, sidecarExpiresAtMs: now - HOUR });
    storeDeviceToken();
    const server = authServer([]);

    const tab = await openTab();
    // Must not connect speculatively on a lapsed session, even with a stored device token.
    expect(tab.connects).toEqual([]);
    render(createElement(tab.GatewayProvider, null, createElement("div", { "data-testid": "child" }, "ready")));
    expect(screen.queryByTestId("child")).not.toBeInTheDocument();

    server.release();
    await tab.loaded;

    expect(server.presented).toEqual(["session-0"]);
    expect(tab.connects).toEqual([]);
    expect(isConfigured()).toBe(false);
  });

  it("waits for refresh when the stored session has no sidecarExpiresAtMs stamp", async () => {
    installLocks();
    signIn("session-0"); // legacy unstamped session
    storeDeviceToken();
    const server = authServer(["session-0"]);

    const tab = await openTab();
    expect(tab.connects).toEqual([]);

    server.release();
    await tab.loaded;

    expect(server.presented).toEqual(["session-0"]);
    expect(tab.connects).toEqual([expect.objectContaining({ sidecarToken: "session-1" })]);
  });

  it("keeps the live connection when the parallel refresh fails with 503", async () => {
    installLocks();
    const now = Date.now();
    signIn("session-0", { sidecarIssuedAtMs: now - HOUR, sidecarExpiresAtMs: now + 23 * HOUR });
    storeDeviceToken();
    const server = authServer(["session-0"]);
    server.failure = 503;

    const tab = await openTab();
    expect(tab.connects).toHaveLength(1);

    server.release();
    await tab.loaded;

    expect(isConfigured()).toBe(true);
    expect(loadConfig().sidecarToken).toBe("session-0");
    expect(localStorage.getItem(TOKEN_STORAGE_KEY)).not.toBeNull();
    expect(localStorage.getItem("agency-device-identity-v1")).not.toBeNull();
    expect(tab.disconnects()).toBe(0);
  });
});

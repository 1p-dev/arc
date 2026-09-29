import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isConfigured, loadConfig, saveConfig } from "@/gateway/settings";
import type { GatewayConfig } from "@/gateway/types";

/**
 * Two tabs, one session (#892).
 *
 * Every tab of a browser shares one Easy auth session token in localStorage,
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
    snapshot = null;
    connect(config: GatewayConfig) {
      this.connects.push(config);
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
const GATEWAY_URL = "wss://easy.example.test/ws";
const LOCK = "easy:auth-session-refresh";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function signIn(sidecarToken: string): void {
  saveConfig({
    url: GATEWAY_URL,
    token: "",
    bootstrapToken: "bootstrap-0",
    sessionKey: "team-agent-main",
    language: "English",
    sidecarUrl: "",
    sidecarToken,
  });
}

interface Tab {
  connects: GatewayConfig[];
  loaded: Promise<void>;
}

/** Load the app in a new tab: a fresh store module, whose load refreshes the session. */
async function openTab(): Promise<Tab> {
  vi.resetModules();
  const store = await import("@/gateway/store");
  const client = store.gatewayClient as unknown as { connects: GatewayConfig[] };
  return { connects: client.connects, loaded: store.initialConnectPromise };
}

type Failure = "network" | number;

/**
 * The runtime's refresh route, as far as a browser can see it. The answer is
 * decided when a request arrives: the first to present a live token spends it
 * and gets a new one, and any later request presenting it gets 401. Answers are
 * held until `release()`, so tabs can be loaded "at once".
 */
function authServer(live: string[]) {
  const tokens = new Set(live);
  let minted = 0;
  let open!: () => void;
  const released = new Promise<void>((resolve) => (open = resolve));
  const server = {
    presented: [] as string[],
    failure: null as Failure | null,
    delayMs: { ok: 0, unauthorised: 20 },
    release: () => open(),
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toMatch(/\/api\/auth\/refresh$/);
    const bearer = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "";
    server.presented.push(bearer);
    const failure = server.failure;
    let status = 200;
    let body: unknown = null;
    if (failure === null) {
      if (tokens.delete(bearer)) {
        minted += 1;
        tokens.add(`session-${minted}`);
        body = { token: `session-${minted}`, bootstrapToken: `bootstrap-${minted}`, gatewayUrl: GATEWAY_URL }; // secret-scan-ok: fake tokens
      } else {
        status = 401;
      }
    }
    await released;
    await sleep(status === 200 ? server.delayMs.ok : server.delayMs.unauthorised);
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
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

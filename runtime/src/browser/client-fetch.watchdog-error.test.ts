import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserDispatchRequest, BrowserDispatchResponse } from "./routes/dispatcher.js";

/**
 * The watchdog's message is what the agent reads, so nothing between the route
 * and the tool may rewrite it (#675). The transport wrapper has two enhancers
 * that would -- one for unreachable services, one for its own deadline -- and
 * neither must claim this error.
 */

const WATCHDOG_MESSAGE =
  'browser action timed out: "snapshot" gave no answer within 63s on profile "ghl" and was abandoned; ' +
  "its tab was closed because the call hung; the browser and its other tabs are still open, so open the page again to go on. Retry once with less of the page at a time.";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(() => ({ gateway: { auth: { token: "loopback-token" } } })),
  resolveBrowserControlAuth: vi.fn(() => ({ token: "loopback-token", password: undefined })),
  getBridgeAuthForPort: vi.fn(() => null),
  startBrowserControlServiceFromConfig: vi.fn(async () => ({ ok: true })),
  dispatch: vi.fn(async (_req: BrowserDispatchRequest): Promise<BrowserDispatchResponse> => {
    return { status: 504, body: { error: WATCHDOG_MESSAGE } };
  }),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return { ...actual, loadConfig: mocks.loadConfig };
});
vi.mock("./control-service.js", () => ({
  createBrowserControlContext: vi.fn(() => ({})),
  startBrowserControlServiceFromConfig: mocks.startBrowserControlServiceFromConfig,
}));
vi.mock("./control-auth.js", () => ({ resolveBrowserControlAuth: mocks.resolveBrowserControlAuth }));
vi.mock("./bridge-auth-registry.js", () => ({ getBridgeAuthForPort: mocks.getBridgeAuthForPort }));
vi.mock("./routes/dispatcher.js", () => ({
  createBrowserRouteDispatcher: vi.fn(() => ({ dispatch: mocks.dispatch })),
}));

let fetchBrowserJson: typeof import("./client-fetch.js").fetchBrowserJson;

beforeEach(async () => {
  vi.resetModules();
  mocks.dispatch.mockClear();
  ({ fetchBrowserJson } = await import("./client-fetch.js"));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser transport: the watchdog's error", () => {
  it("reaches the caller word for word", async () => {
    const thrown = await fetchBrowserJson("/snapshot?profile=ghl", { timeoutMs: 65_000 }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(WATCHDOG_MESSAGE);
    expect((thrown as Error).message).not.toContain("Can't reach");
    expect((thrown as Error).message).not.toContain("may still be healthy");
  });

  it("hands the route its own deadline, which is what the budget is set inside", async () => {
    await fetchBrowserJson("/snapshot?profile=ghl", { timeoutMs: 65_000 }).catch(() => {});
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.dispatch.mock.calls[0]?.[0]).toMatchObject({
      path: "/snapshot",
      transportTimeoutMs: 65_000,
    });
  });
});

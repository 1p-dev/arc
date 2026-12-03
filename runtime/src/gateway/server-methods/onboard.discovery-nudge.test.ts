import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  maybeRefreshProviderDiscovery: vi.fn(),
  checkOnboardStatus: vi.fn(() => ({ hasCredentials: true, sources: [], providers: [] })),
  backfillAccountProfiles: vi.fn(async () => {}),
}));

vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  maybeRefreshProviderDiscovery: mocks.maybeRefreshProviderDiscovery,
}));
vi.mock("../../agents/auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: mocks.checkOnboardStatus,
}));
vi.mock("../../agents/auth-profiles/account-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/account-identity.js")>()),
  backfillAccountProfiles: mocks.backfillAccountProfiles,
}));

import { onboardHandlers } from "./onboard.js";

afterEach(() => {
  mocks.maybeRefreshProviderDiscovery.mockReset();
});

describe("onboard.status discovery nudge (T-1203)", () => {
  it("fires maybeRefreshProviderDiscovery fire-and-forget without blocking the onboard.status reply", async () => {
    let ok = false;
    await onboardHandlers["onboard.status"]({
      params: {},
      respond: (succeeded: boolean) => {
        ok = succeeded;
      },
      context: {
        logGateway: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
      },
    } as never);

    expect(ok).toBe(true);
    expect(mocks.maybeRefreshProviderDiscovery).toHaveBeenCalledTimes(1);
    expect(mocks.maybeRefreshProviderDiscovery).toHaveBeenCalledWith();
  });

  it("still replies ok even if checkOnboardStatus runs right after the nudge", async () => {
    const order: string[] = [];
    mocks.maybeRefreshProviderDiscovery.mockImplementation(() => {
      order.push("nudge");
    });
    mocks.checkOnboardStatus.mockImplementationOnce(() => {
      order.push("status");
      return { hasCredentials: true, sources: [], providers: [] };
    });

    let ok = false;
    await onboardHandlers["onboard.status"]({
      params: {},
      respond: (succeeded: boolean) => {
        ok = succeeded;
      },
      context: {
        logGateway: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
      },
    } as never);

    expect(ok).toBe(true);
    expect(order).toEqual(["nudge", "status"]);
  });
});

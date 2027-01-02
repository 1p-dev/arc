import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "../method-scopes.js";
import type { PlayerOneAuthService } from "../player-one-auth-service.js";

const mocks = vi.hoisted(() => ({
  maybeRefreshProviderDiscovery: vi.fn(),
  checkOnboardStatus: vi.fn(
    (): { hasCredentials: boolean; sources: string[]; providers: Record<string, unknown>[] } => ({
      hasCredentials: false,
      sources: [],
      providers: [],
    }),
  ),
  backfillAccountProfiles: vi.fn(async () => {}),
  peekProcessPlayerOneAuthService: vi.fn<() => PlayerOneAuthService | undefined>(),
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
vi.mock("../player-one-auth-process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../player-one-auth-process.js")>()),
  peekProcessPlayerOneAuthService: mocks.peekProcessPlayerOneAuthService,
}));

import { onboardHandlers } from "./onboard.js";

function adminAuthService(deviceId: string): PlayerOneAuthService {
  return {
    getUserByDeviceId: (id: string) =>
      id === deviceId ? { id: "admin-1", username: "owner", role: "admin", isSeedUser: true } : null,
  } as unknown as PlayerOneAuthService;
}

/** What Arc's own page says it is when it connects; a connection that names no client is not the owner's. */
const BROWSER = { id: "player-one-control-ui", mode: "webchat" };

async function callOnboardStatus(client: unknown): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> = {};
  await onboardHandlers["onboard.status"]({
    params: {},
    client,
    respond: (ok: boolean, body?: Record<string, unknown>) => {
      expect(ok).toBe(true);
      payload = body ?? {};
    },
    context: {
      logGateway: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
    },
  } as never);
  return payload;
}

afterEach(() => {
  mocks.maybeRefreshProviderDiscovery.mockReset();
  mocks.checkOnboardStatus.mockReturnValue({ hasCredentials: false, sources: [], providers: [] });
  mocks.peekProcessPlayerOneAuthService.mockReset();
});

describe("onboard.status pre-account restore fields", () => {
  it("requires an explicit operator role before reporting canRestoreBeforeAccount", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(adminAuthService("dev-owner"));

    const missingRole = await callOnboardStatus({
      connect: { scopes: [ADMIN_SCOPE], device: { id: "dev-owner" }, client: BROWSER },
    });
    expect(missingRole.canRestoreBeforeAccount).toBeUndefined();
    expect(missingRole.pendingRestoreImportId).toBeUndefined();

    const noClient = await callOnboardStatus(undefined);
    expect(noClient.canRestoreBeforeAccount).toBeUndefined();

    const explicitOperator = await callOnboardStatus({
      connect: { role: "operator", scopes: [ADMIN_SCOPE], device: { id: "dev-owner" }, client: BROWSER },
    });
    expect(explicitOperator.canRestoreBeforeAccount).toBe(true);
  });

  it("omits canRestoreBeforeAccount when credentials already exist", async () => {
    mocks.checkOnboardStatus.mockReturnValue({ hasCredentials: true, sources: [], providers: [] });
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(adminAuthService("dev-owner"));

    const payload = await callOnboardStatus({
      connect: { role: "operator", scopes: [ADMIN_SCOPE], device: { id: "dev-owner" }, client: BROWSER },
    });
    expect(payload.canRestoreBeforeAccount).toBeUndefined();
    expect(payload.pendingRestoreImportId).toBeUndefined();
  });

  it("omits canRestoreBeforeAccount when hasCredentials is false only because a linked router key was left out; twin without a linked router offers it", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(adminAuthService("dev-owner"));
    const adminClient = {
      connect: { role: "operator", scopes: [ADMIN_SCOPE], device: { id: "dev-owner" }, client: BROWSER },
    };

    mocks.checkOnboardStatus.mockReturnValue({
      hasCredentials: false,
      sources: [],
      providers: [
        {
          id: "cliproxy:default",
          provider: "cliproxy",
          source: "profile",
          type: "api_key",
          providerSwitchedOff: false,
          routerKeyLinked: true,
        },
      ],
    });
    const withEmptyRouter = await callOnboardStatus(adminClient);
    expect(withEmptyRouter.canRestoreBeforeAccount).toBeUndefined();
    expect(withEmptyRouter.pendingRestoreImportId).toBeUndefined();

    // Twin: same admin caller, differing only in having no linked router connected.
    mocks.checkOnboardStatus.mockReturnValue({ hasCredentials: false, sources: [], providers: [] });
    const withoutRouter = await callOnboardStatus(adminClient);
    expect(withoutRouter.canRestoreBeforeAccount).toBe(true);
  });

  it("omits canRestoreBeforeAccount for an Arc app connection", async () => {
    mocks.peekProcessPlayerOneAuthService.mockReturnValue(adminAuthService("dev-owner"));

    const payload = await callOnboardStatus({
      connect: { role: "operator", scopes: [ADMIN_SCOPE], device: { id: "dev-owner" }, client: BROWSER },
      internal: { app: { source: "arc", name: "arc-live", mintedByOwner: true } },
    });
    expect(payload.canRestoreBeforeAccount).toBeUndefined();
    expect(payload.pendingRestoreImportId).toBeUndefined();
  });
});

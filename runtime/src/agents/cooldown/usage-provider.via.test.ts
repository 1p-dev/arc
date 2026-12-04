import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";

const ROUTER_CLIENT_KEY = "test-router-client-key"; // secret-scan-ok: inert fixture
const MANAGEMENT_KEY = "test-router-management-key"; // secret-scan-ok: inert fixture
const NOW = Date.parse("2026-12-04T09:16:00Z");

const mocks = vi.hoisted(() => ({
  usageKey: vi.fn(async () => ({
    ok: true as const,
    secret: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
    routerRoot: "https://router.example.test",
  })),
}));

vi.mock("../../gateway/router-panel/usage-key.js", () => ({
  resolveRouterManagementUsageKey: mocks.usageKey,
}));

import { resolveAccountUsageProvider, setUsageLoaderForTests } from "./usage-provider.js";

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_CLIENT_KEY },
      "google-antigravity:via:cliproxy:a2": {
        type: "api_key",
        provider: "google-antigravity",
        key: ROUTER_CLIENT_KEY,
        accountKind: "subscription",
        servedModels: ["gemini-3.1-pro", "claude-opus-4-6-thinking"],
        servedKinds: ["chat"],
        display: { plan: "Antigravity", status: "active" },
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "d1-antigravity-ref",
          label: "CLIProxyAPI",
        },
      },
      "google-antigravity:via:cliproxy:api1": {
        type: "api_key",
        provider: "google-antigravity",
        key: ROUTER_CLIENT_KEY,
        accountKind: "api",
        servedModels: ["gemini-3.1-pro"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "api1",
          ref: "api-ref",
          label: "CLIProxyAPI",
        },
      },
      "google-antigravity:node-pc": {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-pc",
        nodeName: "PC",
        harness: "antigravity",
        status: "signed-in",
        statusAt: NOW,
      },
    },
    usageStats: {},
  };
}

describe("resolveAccountUsageProvider for migrated :via: accounts", () => {
  beforeEach(() => {
    setUsageLoaderForTests(null);
    mocks.usageKey.mockClear();
  });

  afterEach(() => {
    setUsageLoaderForTests(null);
  });

  it("meters google-antigravity:via:cliproxy subscription accounts keyed on credential.via", async () => {
    const a2Snapshot: ProviderUsageSnapshot = {
      provider: "google-antigravity",
      displayName: "Antigravity",
      profileId: "google-antigravity:via:cliproxy:a2",
      viaLabel: "CLIProxyAPI",
      status: "blocked",
      windows: [
        {
          label: "Gemini Models · Week",
          usedPercent: 100,
          resetAt: NOW + 4 * 86_400_000,
          blocked: true,
          accountWide: false,
        },
        {
          label: "Claude and GPT models · Week",
          usedPercent: 100,
          resetAt: NOW + 4 * 86_400_000,
          blocked: true,
          accountWide: false,
        },
      ],
    };
    let capturedOpts: { providers?: string[]; auth?: Array<{ profileId?: string; provider?: string }> } | undefined;
    setUsageLoaderForTests(async (opts) => {
      capturedOpts = opts as typeof capturedOpts;
      return { updatedAt: NOW, providers: [a2Snapshot] };
    });

    const up = resolveAccountUsageProvider({
      provider: "google-antigravity",
      profileId: "google-antigravity:via:cliproxy:a2",
      store: makeStore(),
    });
    expect(up).not.toBeNull();
    expect(await up?.getUsageNow(NOW)).toEqual(a2Snapshot);
    expect(capturedOpts?.providers).toEqual(["google-antigravity"]);
    expect(capturedOpts?.auth).toEqual([
      expect.objectContaining({
        provider: "google-antigravity",
        profileId: "google-antigravity:via:cliproxy:a2",
        token: MANAGEMENT_KEY,
      }),
    ]);
  });

  it("keeps direct Mode 2 google-antigravity machine sign-ins and API-key virtual accounts unmetered", () => {
    const store = makeStore();
    expect(
      resolveAccountUsageProvider({
        provider: "google-antigravity",
        profileId: "google-antigravity:node-pc",
        store,
      }),
    ).toBeNull();
    expect(
      resolveAccountUsageProvider({
        provider: "google-antigravity",
        profileId: "google-antigravity:via:cliproxy:api1",
        store,
      }),
    ).toBeNull();
  });
});

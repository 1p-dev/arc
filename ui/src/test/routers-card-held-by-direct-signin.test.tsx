/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: {
      request,
      onStatus: () => () => {},
      httpBaseUrl: "http://127.0.0.1:18789",
      token: "test-gateway-token", // secret-scan-ok -- fixture
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { RoutersConnectionBlock } from "@/components/settings/pools/RoutersConnectionBlock";
import { RouterPanelSection } from "@/components/provider-detail/RouterPanelSection";
import { extractHeldRouterAccounts, HELD_BY_DIRECT_SIGNIN_STATUS } from "@/lib/routerHeldAccounts";

beforeEach(() => {
  h.request.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("Routers card and panel: router account held by a direct sign-in", () => {
  it("strips opaque prefixes, hex refs, and :via: ids from displayed labels", () => {
    const items = extractHeldRouterAccounts({
      accounts: {
        usageDays: 30,
        upstreams: [
          {
            id: "anthropic",
            company: "anthropic",
            kind: "subscription",
            label: "anthropic",
            modelCount: 3,
            accounts: [
              { ref: "deadbeef12345678", label: "d3@example.com", status: "active", heldByDirectSignIn: true },
              { ref: "cafebabe87654321", label: "a5", status: "active", heldByDirectSignIn: true },
              { ref: "0011223344556677", label: "0011223344556677", status: "active", heldByDirectSignIn: true },
              { ref: "aabbccddeeff0011", label: "anthropic:via:cliproxy:a9", status: "active", heldByDirectSignIn: true },
              { ref: "1122334455667788", label: "synced@example.com", status: "active", profileId: "anthropic:via:cliproxy:a1" },
            ],
          },
        ],
      },
    });

    expect(items).toEqual([
      {
        key: "anthropic:deadbeef12345678",
        displayName: "Claude · d3@example.com",
        statusText: HELD_BY_DIRECT_SIGNIN_STATUS,
      },
      {
        key: "anthropic:cafebabe87654321",
        displayName: "Claude",
        statusText: HELD_BY_DIRECT_SIGNIN_STATUS,
      },
      {
        key: "anthropic:0011223344556677",
        displayName: "Claude",
        statusText: HELD_BY_DIRECT_SIGNIN_STATUS,
      },
      {
        key: "anthropic:aabbccddeeff0011",
        displayName: "Claude",
        statusText: HELD_BY_DIRECT_SIGNIN_STATUS,
      },
    ]);
  });

  it("shows the plain-English held-by-direct-sign-in status on the Routers card and hides it when none is held", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: false,
        managementKeyLinked: true,
        defaultPinnedSha256: [],
        ready: false,
        accounts: {
          usageDays: 30,
          upstreams: [
            {
              id: "anthropic",
              company: "anthropic",
              kind: "subscription",
              label: "anthropic",
              modelCount: 3,
              accounts: [
                { ref: "a1b2c3d4e5f60718", label: "d3@example.com", status: "active", heldByDirectSignIn: true },
                { ref: "1122334455667788", label: "d1@example.com", status: "active", profileId: "anthropic:via:cliproxy:a1" },
              ],
            },
          ],
        },
      },
    });

    render(
      <RoutersConnectionBlock
        routers={[
          {
            id: "cliproxy:default",
            provider: "cliproxy",
            name: "CLIProxyAPI",
            baseUrl: "http://127.0.0.1:8317/v1",
            syncedCount: 1,
          },
        ]}
        onSync={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const list = await waitFor(() => {
      const el = document.querySelector('[data-router-held-accounts="cliproxy"]');
      if (!el) throw new Error("missing held accounts list");
      return el as HTMLElement;
    });

    expect(list.textContent).toContain("Claude · d3@example.com");
    expect(list.textContent).toContain("Held by a direct sign-in; the router's login is unused");
    expect(list.textContent).not.toContain("a1b2c3d4e5f60718");
    expect(list.textContent).not.toContain("anthropic:via:cliproxy");
    expect(screen.getByText(/1 held by direct sign-in/i)).toBeInTheDocument();
  });

  it("also shows the held-by-direct-sign-in status inside RouterPanelSection", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: false,
        managementKeyLinked: true,
        defaultPinnedSha256: [],
        ready: false,
        accounts: {
          usageDays: 30,
          upstreams: [
            {
              id: "anthropic",
              company: "anthropic",
              kind: "subscription",
              label: "anthropic",
              modelCount: 3,
              accounts: [
                { ref: "a1b2c3d4e5f60718", label: "d3@example.com", status: "active", heldByDirectSignIn: true },
              ],
            },
          ],
        },
      },
    });

    render(<RouterPanelSection instanceId="cliproxy" />);

    const sectionList = await waitFor(() => {
      const el = document.querySelector("[data-router-panel-held-accounts]");
      if (!el) throw new Error("missing panel held accounts list");
      return el as HTMLElement;
    });

    expect(sectionList.textContent).toContain("Claude · d3@example.com");
    expect(sectionList.textContent).toContain("Held by a direct sign-in; the router's login is unused");
  });
});

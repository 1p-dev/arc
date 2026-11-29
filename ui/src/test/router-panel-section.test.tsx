/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const request = vi.fn();
  const captureVaultMaterial = vi.fn();
  const open = vi.fn();
  return {
    request,
    captureVaultMaterial,
    open,
    gateway: {
      request,
      httpBaseUrl: "http://127.0.0.1:18789",
      token: "test-gateway-token", // secret-scan-ok -- fixture
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
}));

vi.mock("@/gateway/vaultApi", () => ({
  captureVaultMaterial: h.captureVaultMaterial,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { RouterPanelSection } from "@/components/provider-detail/RouterPanelSection";

const CODE = "R".repeat(43); // secret-scan-ok -- synthetic test code

beforeEach(() => {
  h.request.mockReset();
  h.captureVaultMaterial.mockReset();
  h.open.mockReset();
  vi.stubGlobal("open", h.open);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RouterPanelSection", () => {
  it("renders nothing for non-router providers", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "openai",
        supported: false,
        enabled: true,
        hasBaseUrl: false,
        routerOriginConfigured: true,
        managementKeyLinked: false,
        defaultPinnedSha256: [],
        ready: false,
        reason: "not_router_provider",
      },
    });

    const { container } = render(<RouterPanelSection instanceId="openai" />);
    await waitFor(() => expect(h.request).toHaveBeenCalledWith("routers.panel.status", { instanceId: "openai" }));
    expect(container.firstChild).toBeNull();
  });

  it("saves a management key straight to Vault and opens the panel in a new tab", async () => {
    const missingKeyStatus = {
      instanceId: "cliproxy",
      supported: true,
      enabled: true,
      hasBaseUrl: true,
      routerOriginConfigured: true,
      routerOrigin: "https://mai-router.1p-ugc.example",
      managementKeyLinked: false,
      defaultPinnedSha256: [],
      ready: false,
      reason: "missing_management_key",
      reasonDetail: "Link this router's management key from the Vault before opening its panel.",
    };
    const readyStatus = {
      ...missingKeyStatus,
      managementKeyLinked: true,
      managementKeyItem: { id: "vault-item-99", name: "cliproxy-mgmt", title: "cliproxy management key" },
      ready: true,
      reason: undefined,
      reasonDetail: undefined,
    };
    const signinUrl = `https://mai-router.1p-ugc.example/__router__/cliproxy/signin?code=${CODE}`;

    h.request
      .mockResolvedValueOnce({ ok: true, payload: missingKeyStatus })
      .mockResolvedValueOnce({ ok: true, payload: readyStatus })
      .mockResolvedValueOnce({
        ok: true,
        payload: { url: signinUrl, expiresAt: Date.now() + 120_000, routerOrigin: "https://mai-router.1p-ugc.example" },
      });
    h.captureVaultMaterial.mockResolvedValue({ item: { ref: { id: "vault-item-99" } } });
    h.open.mockReturnValue({});

    render(<RouterPanelSection instanceId="cliproxy" />);

    const input = await screen.findByLabelText("CLIProxyAPI management key");
    expect(screen.getByRole("button", { name: /Open Router Panel/i })).toBeDisabled();

    fireEvent.change(input, { target: { value: "my-router-admin-secret" } });
    fireEvent.click(screen.getByRole("button", { name: /Save key to Vault/i }));

    await waitFor(() => expect(screen.getByText("cliproxy management key")).toBeInTheDocument());
    expect(h.captureVaultMaterial).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledWith("routers.panel.setManagementKey", {
      instanceId: "cliproxy",
      vaultItemId: "vault-item-99",
    });

    const openBtn = screen.getByRole("button", { name: /Open Router Panel/i });
    expect(openBtn).toBeEnabled();
    fireEvent.click(openBtn);

    await waitFor(() => expect(h.open).toHaveBeenCalledWith(signinUrl, "_blank", "noopener,noreferrer"));
  });

  it("disables Open Router Panel and explains why when isolated origin is unset", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: false,
        managementKeyLinked: true,
        managementKeyItem: { id: "vault-item-1", name: "mgmt", title: "CLIProxy Admin" },
        defaultPinnedSha256: [],
        ready: false,
        reason: "router_origin_not_configured",
        reasonDetail: "Set PLAYER_ONE_ROUTER_URL to a dedicated isolated origin to open the router panel.",
      },
    });

    render(<RouterPanelSection instanceId="cliproxy" />);

    expect(await screen.findByText(/PLAYER_ONE_ROUTER_URL/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Open Router Panel/i })).toBeDisabled();
  });
});

/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const request = vi.fn();
  const captureVaultMaterial = vi.fn();
  return {
    request,
    captureVaultMaterial,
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

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/gateway/vaultApi", () => ({
  captureVaultMaterial: h.captureVaultMaterial,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { toast } from "sonner";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { RouterPanelSection, namingToast } from "@/components/provider-detail/RouterPanelSection";

beforeEach(() => {
  h.request.mockReset();
  h.captureVaultMaterial.mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

afterEach(() => {
  cleanup();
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

  it("saves a management key straight to Vault and renders a native noopener new-tab launch link", async () => {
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

    h.request
      .mockResolvedValueOnce({ ok: true, payload: missingKeyStatus })
      .mockResolvedValueOnce({ ok: true, payload: readyStatus });
    h.captureVaultMaterial.mockResolvedValue({ item: { ref: { id: "vault-item-99" } } });

    render(<RouterPanelSection instanceId="cliproxy" />);

    const input = await screen.findByLabelText("CLIProxyAPI management key");
    // No greyed second button and no setup line while the key is missing.
    expect(screen.queryByRole("button", { name: /Open/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open management/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/before opening its panel/i)).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "dummy-router-admin-secret" } });
    fireEvent.click(screen.getByRole("button", { name: /Save key to Vault/i }));

    await waitFor(() => expect(screen.getByText("cliproxy management key")).toBeInTheDocument());
    expect(h.captureVaultMaterial).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledWith("routers.panel.setManagementKey", {
      instanceId: "cliproxy",
      vaultItemId: "vault-item-99",
    });

    // Native `<a target="_blank" rel="noopener noreferrer">` preserves user activation and avoids window.open null semantics.
    const openLink = screen.getByRole("link", { name: /Open management/i });
    expect(openLink).toHaveAttribute("href", "/admin/routers/cliproxy");
    expect(openLink).toHaveAttribute("target", "_blank");
    expect(openLink).toHaveAttribute("rel", "noopener noreferrer");
  });

  // Frank, 1 Dec 10:12: one "Open management" entry, and no env-var names or setup text in the window.
  it("opens the router's own Management Center when the built-in panel is off, and says nothing about it", async () => {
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
        links: {
          management: "https://providers.1p.dev/management.html",
          priorityList: "https://providers.1p.dev/management.html#/routing",
        },
      },
    });

    const { container } = render(<RouterPanelSection instanceId="cliproxy" />);

    const links = await screen.findAllByRole("link", { name: /Open management/i });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "https://providers.1p.dev/management.html");
    expect(links[0]).toHaveAttribute("data-router-link-via", "direct");
    expect(screen.queryByText(/Open Router Panel/i)).not.toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: /Open/i })).toHaveLength(0);
    expect(container.textContent).not.toMatch(/PLAYER_ONE_|isolated origin|dedicated/i);
  });

  it("opens the built-in panel from the same single entry when it is ready", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: true,
        routerOrigin: "https://mai-router.1p-ugc.example",
        managementKeyLinked: true,
        managementKeyItem: { id: "vault-item-1", name: "mgmt", title: "CLIProxy Admin" },
        defaultPinnedSha256: [],
        ready: true,
        links: {
          management: "https://providers.1p.dev/management.html",
          priorityList: "https://providers.1p.dev/management.html#/routing",
        },
      },
    });

    render(<RouterPanelSection instanceId="cliproxy" />);

    const links = await screen.findAllByRole("link", { name: /Open management/i });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "/admin/routers/cliproxy");
    expect(links[0]).toHaveAttribute("data-router-link-via", "panel");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("link", { name: /Priority list/i })).toHaveAttribute(
      "href",
      "https://providers.1p.dev/management.html#/routing",
    );
  });

  it.each(["router_origin_not_configured", "missing_management_key", "provider_disabled", "missing_base_url"])(
    "shows no setup line for %s",
    async (reason) => {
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
          reason,
          reasonDetail: "Set PLAYER_ONE_ROUTER_URL first.",
        },
      });
      const { container } = render(<RouterPanelSection instanceId="cliproxy" />);
      await screen.findByText(/Router management panel/i);
      expect(container.textContent).not.toMatch(/PLAYER_ONE_ROUTER_URL/);
      expect(container.querySelector("[data-router-panel-reason]")).toBeNull();
    },
  );

  it("keeps the linked key and the Vault-locked line, and opens only the router's own page", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: true,
        routerOrigin: "https://mai-router.1p-ugc.example",
        managementKeyLinked: true,
        defaultPinnedSha256: [],
        ready: false,
        reason: "vault_unavailable",
        reasonDetail: "Vault is locked. Unlock the Vault before using the router management panel.",
        // The server fills links from the address before it checks the Vault item.
        links: {
          management: "https://providers.1p.dev/management.html",
          priorityList: "https://providers.1p.dev/management.html#/routing",
        },
      },
    });

    render(<RouterPanelSection instanceId="cliproxy" />);

    expect(await screen.findByText("Management key linked in Vault")).toBeInTheDocument();
    expect(screen.getByText(/Vault is locked/i)).toBeInTheDocument();
    const links = screen.getAllByRole("link", { name: /Open management/i });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "https://providers.1p.dev/management.html");
    expect(links[0]).toHaveAttribute("data-router-link-via", "direct");
    expect(screen.queryAllByRole("button", { name: /Open/i })).toHaveLength(0);
  });
});

describe("ProviderDetailModal CLIProxyAPI-only router panel gating", () => {
  it("never mounts RouterPanelSection or queries routers.panel.status for non-CLIProxyAPI providers", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai"
        title="OpenAI"
        showRouterPanelControls
      />,
    );

    expect(h.request).not.toHaveBeenCalled();
    expect(screen.queryByText(/Router management panel/i)).not.toBeInTheDocument();
    expect(screen.getByText("No more details available.")).toBeInTheDocument();
  });

  it("mounts RouterPanelSection only for CLIProxyAPI when showRouterPanelControls is enabled", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: true,
        routerOrigin: "https://mai-router.1p-ugc.example",
        managementKeyLinked: true,
        managementKeyItem: { id: "vault-item-1", name: "CLIProxy Admin" },
        defaultPinnedSha256: [],
        ready: true,
      },
    });

    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="cliproxy"
        title="CLIProxyAPI"
        showRouterPanelControls
      />,
    );

    await waitFor(() => expect(h.request).toHaveBeenCalledWith("routers.panel.status", { instanceId: "cliproxy" }));
    expect(await screen.findByRole("link", { name: /Open management/i })).toHaveAttribute(
      "href",
      "/admin/routers/cliproxy",
    );
  });

  it("never mounts RouterPanelSection or shows router address/key for a synced virtual account, showing only Through <router>", () => {
    const onChange = vi.fn();
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
        defaultName="claude-1"
        showRouterPanelControls
        routerType="cliproxy"
        viaLabel="providers.1p.dev"
        address={{ value: "https://providers.1p.dev/v1", onChange }}
        credential={{ authType: "API key", keyPreview: "Vault key", source: "Saved profile" }}
      />,
    );

    expect(h.request).not.toHaveBeenCalled();
    expect(screen.queryByText(/Router management panel/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Address")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Change/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Vault key")).not.toBeInTheDocument();
    expect(screen.getByText("Through")).toBeInTheDocument();
    expect(screen.getByText("providers.1p.dev")).toBeInTheDocument();
  });

  it("renders a synced virtual account modal subtitle with 'Through <Router>', never bare router id or raw via: id", () => {
    const { rerender } = render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="google-antigravity"
        profileId="google-antigravity:via:cliproxy:a2"
        title="Antigravity"
        defaultName="alice@example.com"
        customName="D1"
        viaLabel="CLIProxyAPI"
        account={{
          provider: "google-antigravity",
          profileSource: "oauth",
          email: "alice@example.com",
          fetchedAt: 0,
        }}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Antigravity")).toBeInTheDocument();
    expect(within(dialog).getAllByText("alice@example.com").length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText("Through CLIProxyAPI")).toBeInTheDocument();
    expect(dialog.textContent).not.toContain("via:cliproxy:a2");

    // Unnamed account titled by email: shows "<Service> · Through CLIProxyAPI".
    rerender(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="anthropic"
        profileId="anthropic:via:cliproxy:a1"
        title="Claude"
        defaultName="bob@example.com"
        viaLabel="CLIProxyAPI"
        account={{
          provider: "anthropic",
          profileSource: "oauth",
          email: "bob@example.com",
          fetchedAt: 0,
        }}
      />,
    );
    expect(within(screen.getByRole("dialog")).getByText("Claude")).toBeInTheDocument();
    expect(within(screen.getByRole("dialog")).getByText("Through CLIProxyAPI")).toBeInTheDocument();
  });
});

// Router plan B-6 (Frank, 1 Dec 00:14-00:15): the CLIProxyAPI entry links to the router's own Management Center and
// its priority list, opening in a new tab; Arc never shows or edits the router's priority order.
describe("RouterPanelSection: links to the router's own panel", () => {
  const base = {
    instanceId: "cliproxy",
    supported: true,
    enabled: true,
    hasBaseUrl: true,
    routerOriginConfigured: false,
    managementKeyLinked: true,
    defaultPinnedSha256: [],
    ready: false,
    reason: "router_origin_not_configured",
  };

  it("shows Open management and Priority list from the router's address, each in a new tab", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        ...base,
        links: {
          management: "https://providers.1p.dev/management.html",
          priorityList: "https://providers.1p.dev/management.html#/routing",
        },
      },
    });
    render(<RouterPanelSection instanceId="cliproxy" />);
    const management = await screen.findByRole("link", { name: /Open management/i });
    expect(management).toHaveAttribute("href", "https://providers.1p.dev/management.html");
    expect(management).toHaveAttribute("target", "_blank");
    expect(management).toHaveAttribute("rel", "noopener noreferrer");
    const priority = screen.getByRole("link", { name: /Priority list/i });
    expect(priority).toHaveAttribute("href", "https://providers.1p.dev/management.html#/routing");
    expect(priority).toHaveAttribute("target", "_blank");
  });

  it("shows neither when the server sent none, and drops a link that is not the router's own page", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        ...base,
        links: {
          management: "javascript://router.example.test/management.html",
          priorityList: "https://providers.1p.dev/management.html?key=abc#/routing",
        },
      },
    });
    const { container } = render(<RouterPanelSection instanceId="cliproxy" />);
    await screen.findByText(/Router management panel/i);
    expect(screen.queryByRole("link", { name: /Open management/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Priority list/i })).not.toBeInTheDocument();
    expect(container.querySelector("[data-router-management-links]")).toBeNull();
  });
});

// Router full integration S6: a link is shown only when it is the router's own page, exactly.
describe("RouterPanelSection: links that are not the router's own page", () => {
  const base = {
    instanceId: "cliproxy",
    supported: true,
    enabled: true,
    hasBaseUrl: true,
    routerOriginConfigured: false,
    managementKeyLinked: true,
    defaultPinnedSha256: [],
    ready: false,
  };

  it("(U2) drops a management link that carries user info", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        ...base,
        links: {
          management: "https://u:p@router.example.test/management.html", // secret-scan-ok: fake
          priorityList: "https://router.example.test/management.html#/routing",
        },
      },
    });
    render(<RouterPanelSection instanceId="cliproxy" />);
    expect(await screen.findByRole("link", { name: /Priority list/i })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open management/i })).not.toBeInTheDocument();
  });

  it("(U5) drops a priority list link with the wrong hash", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        ...base,
        links: {
          management: "https://router.example.test/management.html",
          priorityList: "https://router.example.test/management.html#/other",
        },
      },
    });
    render(<RouterPanelSection instanceId="cliproxy" />);
    expect(await screen.findByRole("link", { name: /Open management/i })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Priority list/i })).not.toBeInTheDocument();
  });
});

describe("RouterPanelSection: one-time automatic naming prompt (option a)", () => {
  const baseStatus = {
    instanceId: "cliproxy",
    supported: true,
    enabled: true,
    hasBaseUrl: true,
    routerOriginConfigured: false,
    managementKeyLinked: true,
    defaultPinnedSha256: [],
    ready: false,
  };

  it.each([undefined, false])(
    "renders no naming prompt when needsAutoNamingConsent is %s (even if status includes legacy unnamed accounts)",
    async (needsAutoNamingConsent) => {
      h.request.mockResolvedValue({
        ok: true,
        payload: {
          ...baseStatus,
          ...(needsAutoNamingConsent !== undefined ? { needsAutoNamingConsent } : {}),
          accounts: {
            usageDays: 30,
            upstreams: [
              {
                id: "claude",
                company: "Anthropic",
                kind: "sign-in",
                label: "Claude",
                source: "management",
                modelCount: 3,
                accounts: [{ ref: "1", label: "label-a1", status: "active", nameState: "unnamed" }],
              },
            ],
          },
        },
      });
      const { container } = render(<RouterPanelSection instanceId="cliproxy" />);
      await screen.findByText(/Router management panel/i);
      expect(screen.queryByText("Not named yet")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Name accounts" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Enable automatic naming" })).not.toBeInTheDocument();
      expect(container.querySelector("[data-router-unnamed-accounts]")).toBeNull();
      expect(container.querySelector("[data-router-auto-naming-consent]")).toBeNull();
    },
  );

  it("hides the one-time prompt when the management key is unlinked or locked even if needsAutoNamingConsent is true", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        ...baseStatus,
        managementKeyLinked: true,
        reason: "vault_unavailable",
        reasonDetail: "Vault is locked.",
        needsAutoNamingConsent: true,
      },
    });
    const { container } = render(<RouterPanelSection instanceId="cliproxy" />);
    await screen.findByText(/Router management panel/i);
    expect(container.querySelector("[data-router-auto-naming-consent]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable automatic naming" })).not.toBeInTheDocument();
  });

  it("shows a single one-time Enable automatic naming button when needsAutoNamingConsent is true, writes nothing before confirm, and disappears after confirm", async () => {
    const initial = { ...baseStatus, needsAutoNamingConsent: true };
    const afterConsent = { ...baseStatus, needsAutoNamingConsent: false };
    h.request
      .mockResolvedValueOnce({ ok: true, payload: initial })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          naming: {
            ok: true,
            named: [
              { ref: "idx-claude-1", prefix: "a1" },
              { ref: "idx-codex-1", prefix: "a2" },
            ],
            unverified: [],
            skipped: [],
            unknown: [],
          },
          status: afterConsent,
        },
      });

    render(<RouterPanelSection instanceId="cliproxy" />);

    const trigger = await screen.findByRole("button", { name: "Enable automatic naming" });
    expect(screen.queryByText("Not named yet")).not.toBeInTheDocument();

    // Opening the confirm dialog writes nothing yet; Cancel leaves state untouched.
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.querySelector("[data-router-auto-naming-shared]")).toHaveTextContent(/Other apps that use this router/i);
    expect(h.request).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(h.request).toHaveBeenCalledTimes(1);

    // Re-open and confirm -> calls routers.panel.nameAccounts once, toasts, and hides the one-time prompt.
    fireEvent.click(screen.getByRole("button", { name: "Enable automatic naming" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    const confirmButton = Array.from(confirmDialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Enable automatic naming",
    );
    expect(confirmButton).toBeDefined();
    fireEvent.click(confirmButton!);

    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith("routers.panel.nameAccounts", { instanceId: "cliproxy" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Enable automatic naming" })).not.toBeInTheDocument(),
    );
    expect(toast.success).toHaveBeenCalledWith(
      "Named 2 accounts: a1, a2. Each starts switched off for every use.",
    );
  });

  it("surfaces an error and keeps the button available if enabling automatic naming fails", async () => {
    const initial = { ...baseStatus, needsAutoNamingConsent: true };
    h.request
      .mockResolvedValueOnce({ ok: true, payload: initial })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          naming: { ok: false, code: "read_failed", message: "cliproxy's accounts could not be read." },
          status: initial,
        },
      });

    render(<RouterPanelSection instanceId="cliproxy" />);
    fireEvent.click(await screen.findByRole("button", { name: "Enable automatic naming" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    const confirmButton = Array.from(confirmDialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Enable automatic naming",
    );
    fireEvent.click(confirmButton!);

    expect(await screen.findByRole("alert")).toHaveTextContent("cliproxy's accounts could not be read.");
    expect(screen.getByRole("button", { name: "Enable automatic naming" })).toBeInTheDocument();
  });

  it("formats namingToast for single, empty, and error outcomes", () => {
    expect(namingToast({ ok: true, named: [{ ref: "r1", prefix: "a1" }] })).toBe(
      "Named 1 account: a1. Each starts switched off for every use.",
    );
    expect(namingToast({ ok: true, named: [], unverified: [] })).toBe(
      "Automatic naming enabled. No account needed a name.",
    );
    expect(namingToast({ ok: false, message: "Router refused key." })).toBe("Router refused key.");
  });
});

describe("RouterPanelSection: client key rotation controls (T-1212 PR 2)", () => {
  const baseStatus = {
    instanceId: "cliproxy",
    supported: true,
    enabled: true,
    hasBaseUrl: true,
    routerOriginConfigured: false,
    managementKeyLinked: true,
    managementKeyItem: { id: "vault-mgmt-1", name: "mgmt", title: "Router management key" },
    defaultPinnedSha256: [],
    ready: false,
  };

  it("shows Rotate client key for an Arc-managed key, confirms in dialog, and calls routers.panel.rotateClientKey", async () => {
    const initial = { ...baseStatus, clientKeyKind: "minted" as const, canRotateMintedKey: true };
    h.request
      .mockResolvedValueOnce({ ok: true, payload: initial })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          ok: true,
          rotated: true,
          instanceId: "cliproxy",
          profileId: "cliproxy:default",
          oldKeyLine: "then removed the previous key from the router.",
          status: initial,
        },
      });
    const onRotated = vi.fn();

    render(<RouterPanelSection instanceId="cliproxy" onClientKeyRotated={onRotated} />);
    const rotateTrigger = await screen.findByRole("button", { name: "Rotate client key" });
    expect(screen.getByText("Arc-managed client key")).toBeInTheDocument();

    fireEvent.click(rotateTrigger);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/places, pool order, and billing settings stay unchanged/i);

    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Rotate client key",
    );
    expect(confirmBtn).toBeDefined();
    fireEvent.click(confirmBtn!);

    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith("routers.panel.rotateClientKey", { instanceId: "cliproxy" }),
    );
    expect(onRotated).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Router client key rotated. Places, order, and billing kept.");
  });

  it("shows Change key for a pasted client key and calls onChangeClientKey", async () => {
    const pastedStatus = {
      ...baseStatus,
      managementKeyLinked: false,
      clientKeyKind: "pasted" as const,
      canRotateMintedKey: false,
    };
    h.request.mockResolvedValueOnce({ ok: true, payload: pastedStatus });
    const onChangeKey = vi.fn();

    render(<RouterPanelSection instanceId="cliproxy" onChangeClientKey={onChangeKey} />);
    const changeBtn = await screen.findByRole("button", { name: "Change key" });
    expect(screen.getByText("Pasted client key")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rotate client key" })).not.toBeInTheDocument();

    fireEvent.click(changeBtn);
    expect(onChangeKey).toHaveBeenCalledTimes(1);
  });
});

describe("ProviderDetailModal: a named router instance (old F8)", () => {
  it("mounts the router's controls for an instance a router by its stored type", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        instanceId: "cliproxy-2",
        supported: true,
        enabled: true,
        hasBaseUrl: true,
        routerOriginConfigured: false,
        managementKeyLinked: false,
        defaultPinnedSha256: [],
        ready: false,
        links: {
          management: "https://router.example.test/management.html",
          priorityList: "https://router.example.test/management.html#/routing",
        },
      },
    });
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="cliproxy-2"
        title="CLIProxyAPI"
        showRouterPanelControls
        routerType="cliproxy"
      />,
    );
    await waitFor(() => expect(h.request).toHaveBeenCalledWith("routers.panel.status", { instanceId: "cliproxy-2" }));
    expect(await screen.findByRole("link", { name: /Open management/i })).toHaveAttribute(
      "href",
      "https://router.example.test/management.html",
    );
  });
});


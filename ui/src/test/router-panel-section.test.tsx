/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const request = vi.fn();
  const captureVaultMaterial = vi.fn();
  return {
    request,
    captureVaultMaterial,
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

import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { RouterPanelSection } from "@/components/provider-detail/RouterPanelSection";

beforeEach(() => {
  h.request.mockReset();
  h.captureVaultMaterial.mockReset();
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

describe("RouterPanelSection: accounts not named yet", () => {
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
  const accounts = (named: boolean) => ({
    usageDays: 30,
    upstreams: [
      {
        id: "claude",
        company: "Anthropic",
        kind: "sign-in",
        label: "Claude",
        source: "oauth",
        modelCount: 3,
        accounts: [
          { ref: "1", label: "label-a1", status: "active", profileId: "cliproxy:a1" },
          { ref: "2", label: "label-b2", status: "cooling", ...(named ? { profileId: "cliproxy:b2" } : {}) },
        ],
      },
      {
        id: "codex",
        company: "OpenAI",
        kind: "sign-in",
        label: "Codex",
        source: "oauth",
        modelCount: 2,
        accounts: [{ ref: "7", label: "label-c7", status: "needs-sign-in", ...(named ? { profileId: "cliproxy:c7" } : {}) }],
      },
    ],
  });

  it("lists only the accounts with no Arc account, with their service and status", async () => {
    h.request.mockResolvedValue({ ok: true, payload: { ...base, accounts: accounts(false) } });
    const { container } = render(<RouterPanelSection instanceId="cliproxy" />);
    expect(await screen.findByText("Not named yet")).toBeInTheDocument();
    expect(screen.getByText(/only its pool reaches them/)).toBeInTheDocument();
    const rows = Array.from(container.querySelectorAll("[data-router-unnamed-account]")).map((row) => row.textContent);
    expect(rows).toEqual(["label-b2Claude · Cooling", "label-c7Codex · Needs sign-in"]);
    expect(screen.queryByText("label-a1")).not.toBeInTheDocument();
  });

  it("shows nothing when every account is named, or the accounts are not read", async () => {
    h.request.mockResolvedValue({ ok: true, payload: { ...base, accounts: accounts(true) } });
    const named = render(<RouterPanelSection instanceId="cliproxy" />);
    await screen.findByText(/Router management panel/i);
    expect(named.container.querySelector("[data-router-unnamed-accounts]")).toBeNull();
    named.unmount();

    h.request.mockResolvedValue({ ok: true, payload: base });
    const absent = render(<RouterPanelSection instanceId="cliproxy" />);
    await screen.findByText(/Router management panel/i);
    expect(absent.container.querySelector("[data-router-unnamed-accounts]")).toBeNull();
  });
});

describe("RouterPanelSection: Name accounts (A-1201-12)", () => {
  const status = (named: boolean) => ({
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
          id: "claude",
          company: "Anthropic",
          kind: "sign-in",
          label: "Claude",
          source: "management",
          modelCount: 3,
          accounts: named
            ? [
                { ref: "1", label: "label-a1", status: "active", profileId: "cliproxy:a1" },
                { ref: "2", label: "label-a2", status: "active", profileId: "cliproxy:a2" },
                { ref: "3", label: "label-x3", status: "disabled", nameState: "unknown" },
              ]
            : [
                { ref: "1", label: "label-a1", status: "active", nameState: "unnamed" },
                { ref: "2", label: "label-a2", status: "active", nameState: "unnamed" },
                { ref: "3", label: "label-x3", status: "disabled", nameState: "unknown" },
              ],
        },
      ],
    },
  });

  function route(onName: () => unknown) {
    h.request.mockImplementation(async (method: string) => {
      if (method === "routers.panel.nameAccounts") {
        return onName();
      }
      return { ok: true, payload: status(false) };
    });
  }

  it("offers to name the accounts it can, and writes nothing before the dialog's Name accounts", async () => {
    route(() => ({
      ok: true,
      payload: {
        naming: {
          ok: true,
          named: [
            { ref: "1", prefix: "a1" },
            { ref: "2", prefix: "a2" },
          ],
          unverified: [],
          skipped: [],
          unknown: ["3"],
        },
        status: status(true),
      },
    }));
    const { container } = render(<RouterPanelSection instanceId="cliproxy" />);
    expect(
      await screen.findByText(
        /2 accounts have no name, so Arc can show them but not switch them on or off, pin them or hold their billing/,
      ),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-router-unnamed-account="claude:3"]')?.textContent).toContain(
      "can't tell if named",
    );
    fireEvent.click(screen.getByRole("button", { name: "Name accounts" }));
    expect(await screen.findByText("Name this router's accounts?")).toBeInTheDocument();
    expect(
      screen.getByText(/Other apps that use this router will see these names too: its model list will also show/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Accounts that already have a name keep it. The router still decides their order./)).toBeInTheDocument();
    expect(screen.getByText("2 accounts will be named.")).toBeInTheDocument();
    expect(h.request.mock.calls.map(([method]) => method)).not.toContain("routers.panel.nameAccounts");

    const dialog = document.querySelector("[data-router-name-accounts-dialog]") as HTMLElement;
    fireEvent.click(Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Name accounts")!);
    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith("routers.panel.nameAccounts", { instanceId: "cliproxy" }),
    );
    // The window then shows the named accounts as Arc accounts; only the one it can't tell about is left.
    await waitFor(() => expect(container.querySelector("[data-router-name-accounts-offer]")).toBeNull());
    const rows = Array.from(container.querySelectorAll("[data-router-unnamed-account]")).map((row) => row.textContent);
    expect(rows).toEqual(["label-x3Claude · Disabled"]);
  });

  it("names nothing when the dialog is cancelled", async () => {
    route(() => ({ ok: false, error: { message: "should not be called" } }));
    render(<RouterPanelSection instanceId="cliproxy" />);
    fireEvent.click(await screen.findByRole("button", { name: "Name accounts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Name this router's accounts?")).not.toBeInTheDocument());
    expect(h.request.mock.calls.map(([method]) => method)).not.toContain("routers.panel.nameAccounts");
  });

  it("shows the run's own words when naming fails, and leaves the offer in place", async () => {
    route(() => ({
      ok: true,
      payload: {
        naming: {
          ok: false,
          code: "write_failed",
          message: "Naming stopped: Naming answered HTTP 500. No account was left named, so every account stays as it was.",
        },
        status: status(false),
      },
    }));
    render(<RouterPanelSection instanceId="cliproxy" />);
    fireEvent.click(await screen.findByRole("button", { name: "Name accounts" }));
    const dialog = (await screen.findByText("Name this router's accounts?")).closest(
      "[data-router-name-accounts-dialog]",
    ) as HTMLElement;
    fireEvent.click(Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Name accounts")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("No account was left named");
    expect(screen.getByRole("button", { name: "Name accounts" })).toBeInTheDocument();
  });

  it("offers nothing without a linked key", async () => {
    h.request.mockResolvedValue({ ok: true, payload: { ...status(false), managementKeyLinked: false } });
    render(<RouterPanelSection instanceId="cliproxy" />);
    expect(await screen.findByText(/only its pool reaches them/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Name accounts" })).not.toBeInTheDocument();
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


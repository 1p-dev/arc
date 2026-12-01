/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request }, replace: vi.fn() };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

import RouterPanelOpen from "@/pages/admin/RouterPanelOpen";

const CODE = "C".repeat(43); // secret-scan-ok -- synthetic test code

function open(instanceId = "cliproxy") {
  render(
    <MemoryRouter initialEntries={[`/admin/routers/${instanceId}`]}>
      <Routes>
        <Route path="/admin/routers/:instanceId" element={<RouterPanelOpen />} />
      </Routes>
    </MemoryRouter>,
  );
}

const realLocation = window.location;

beforeEach(() => {
  h.request.mockReset();
  h.replace.mockReset();
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { ...realLocation, replace: h.replace },
  });
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "location", { configurable: true, writable: true, value: realLocation });
});

describe("RouterPanelOpen (/admin/routers/:instanceId)", () => {
  it("mints a one-time code and navigates to the isolated router origin", async () => {
    const routerOrigin = "https://mai-router.1p-ugc.example";
    const url = `${routerOrigin}/__router__/cliproxy/signin?code=${CODE}`;
    h.request.mockResolvedValue({ ok: true, payload: { url, expiresAt: Date.now() + 120_000, routerOrigin } });

    open("cliproxy");

    await waitFor(() => expect(h.replace).toHaveBeenCalledWith(url));
    expect(h.request.mock.calls).toEqual([["routers.panel.signin", { instanceId: "cliproxy" }]]);
  });

  it("offers the router's own management page in one plain line when the built-in panel is off", async () => {
    h.request.mockImplementation(async (method: string) =>
      method === "routers.panel.signin"
        ? { ok: false, error: { code: "UNAVAILABLE", message: "Set PLAYER_ONE_ROUTER_URL to open the router panel." } }
        : {
            ok: true,
            payload: {
              instanceId: "cliproxy",
              supported: true,
              ready: false,
              reason: "router_origin_not_configured",
              links: {
                management: "https://providers.1p.dev/management.html",
                priorityList: "https://providers.1p.dev/management.html#/routing",
              },
            },
          },
    );

    open("cliproxy");

    const link = await screen.findByRole("link", { name: /Open management/i });
    expect(link).toHaveAttribute("href", "https://providers.1p.dev/management.html");
    expect(screen.getByText("This opens the router's own management page.")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/PLAYER_ONE_|unavailable/i);
    expect(h.replace).not.toHaveBeenCalled();
  });

  it.each([
    ["javascript://providers.1p.dev/management.html", "a non-http scheme"],
    ["https://providers.1p.dev/management.html?key=abc", "a query string"],
    ["https://u:p@providers.1p.dev/management.html", "user info"], // secret-scan-ok: fake
  ])("shows the error, not a link, when the router's page link has %s (%s)", async (management) => {
    h.request.mockImplementation(async (method: string) =>
      method === "routers.panel.signin"
        ? { ok: false, error: { code: "UNAVAILABLE", message: "The built-in panel is off here." } }
        : {
            ok: true,
            payload: {
              instanceId: "cliproxy",
              supported: true,
              ready: false,
              reason: "router_origin_not_configured",
              links: { management, priorityList: "" },
            },
          },
    );

    open("cliproxy");

    expect(await screen.findByText("Router management panel unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open management/i })).not.toBeInTheDocument();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("clears the previous instance's fallback link when the instance changes", async () => {
    h.request.mockImplementation(async (method: string, params: { instanceId: string }) => {
      if (method === "routers.panel.signin") {
        return params.instanceId === "cliproxy-b"
          ? { ok: false, error: { code: "INVALID_REQUEST", message: "Enable this provider first." } }
          : { ok: false, error: { code: "UNAVAILABLE", message: "The built-in panel is off here." } };
      }
      return params.instanceId === "cliproxy-b"
        ? { ok: true, payload: { instanceId: "cliproxy-b", supported: true, ready: false, reason: "provider_disabled" } }
        : {
            ok: true,
            payload: {
              instanceId: "cliproxy",
              supported: true,
              ready: false,
              reason: "router_origin_not_configured",
              links: { management: "https://providers.1p.dev/management.html", priorityList: "" },
            },
          };
    });
    function GoToB() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/admin/routers/cliproxy-b")}>
          go-b
        </button>
      );
    }
    render(
      <MemoryRouter initialEntries={["/admin/routers/cliproxy"]}>
        <GoToB />
        <Routes>
          <Route path="/admin/routers/:instanceId" element={<RouterPanelOpen />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole("link", { name: /Open management/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "go-b" }));

    expect(await screen.findByText("Enable this provider first.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open management/i })).not.toBeInTheDocument();
  });

  it("shows the gateway's error when sign-in is refused for another reason", async () => {
    h.request.mockImplementation(async (method: string) =>
      method === "routers.panel.signin"
        ? { ok: false, error: { code: "UNAVAILABLE", message: "Vault is locked." } }
        : { ok: true, payload: { instanceId: "cliproxy", supported: true, ready: false, reason: "vault_unavailable" } },
    );

    open("cliproxy");

    expect(await screen.findByText("Router management panel unavailable")).toBeInTheDocument();
    expect(screen.getByText("Vault is locked.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Open management/i })).not.toBeInTheDocument();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("refuses an unexpected redirect target from the gateway", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: {
        url: "https://evil.example/phish",
        expiresAt: Date.now() + 120_000,
        routerOrigin: "https://mai-router.1p-ugc.example",
      },
    });

    open("cliproxy");

    expect(await screen.findByText("Router management panel unavailable")).toBeInTheDocument();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("rejects invalid instance ids without calling the gateway", async () => {
    open("Bad..Id");

    expect(await screen.findByText("Router management panel unavailable")).toBeInTheDocument();
    expect(h.request).not.toHaveBeenCalled();
  });
});

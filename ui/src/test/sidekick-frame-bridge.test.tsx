import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

/** The bridge navigates through the router; this is how a test sees it. */
const navigated: string[] = [];
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => (to: string) => navigated.push(to) };
});
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresentationProvider } from "@/contexts/PresentationContext";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import type { ConnectionStatus } from "@/gateway/types";
import { SidekickFrameBridge } from "@/components/sidekick/SidekickFrameBridge";
import {
  SIDEKICK_FRAME_CHAT_HERE,
  SIDEKICK_FRAME_NEEDS_SIGN_IN,
  SIDEKICK_FRAME_SHOW_CHAT,
  SIDEKICK_FRAME_SIGN_IN,
  SIDEKICK_FRAME_SIGNED_IN,
} from "@/lib/sidekick-frame";
import { TOKEN_STORAGE_KEY, saveDeviceTokenStore } from "@/gateway/device-identity";
import { defaultConfig, loadConfig, saveConfig } from "@/gateway/settings";

function fakeGateway(status: ConnectionStatus) {
  let listener: ((status: ConnectionStatus, error: string | null) => void) | null = null;
  const client = {
    status,
    error: null,
    onStatus: (fn: typeof listener) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
    disconnect: vi.fn(),
    request: vi.fn(),
  };
  return {
    client: client as unknown as GatewayClient,
    setStatus(next: ConnectionStatus) {
      client.status = next;
      listener?.(next, null);
    },
  };
}

function mount(
  path: string,
  status: ConnectionStatus,
  parent: { postMessage: ReturnType<typeof vi.fn> },
  reloadPage?: () => void,
) {
  const gateway = fakeGateway(status);
  render(
    <MemoryRouter initialEntries={[path]}>
      <PresentationProvider>
        <GatewayContext.Provider value={gateway.client}>
          <SidekickFrameBridge parentWindow={parent as unknown as Window} reloadPage={reloadPage} />
        </GatewayContext.Provider>
      </PresentationProvider>
    </MemoryRouter>,
  );
  return gateway;
}

describe("SidekickFrameBridge", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("asks the host once for a sign in when the panel has no credentials", async () => {
    const parent = { postMessage: vi.fn() };
    const gateway = mount("/sidekick?presentation=sidebar&surface=sidekick-browser", "disconnected", parent);
    await waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledWith({ type: SIDEKICK_FRAME_NEEDS_SIGN_IN }, "*"),
    );
    gateway.setStatus("connecting");
    gateway.setStatus("disconnected");
    // Once, counting the ASKS. The bridge also tells the host which chat it is
    // on, which is a different message and may be sent whenever it changes, so
    // counting every postMessage would make this case about the wrong thing.
    await waitFor(() => {
      const asks = parent.postMessage.mock.calls.filter(
        ([message]) => (message as { type?: string })?.type === SIDEKICK_FRAME_NEEDS_SIGN_IN,
      );
      expect(asks).toHaveLength(1);
    });
  });

  // A chat per tab (operator ruling, 2026-09-20): the page says which chat it
  // is on, the extension files that against the tab in front, and says which
  // chat to show when the person moves to another tab.
  it("tells the host which chat it is on", async () => {
    saveConfig({ ...defaultConfig, url: "wss://instance.example.com/ws", bootstrapToken: "banked" });
    const parent = { postMessage: vi.fn() };
    mount("/sidekick?presentation=sidebar&surface=sidekick-browser", "connected", parent);
    await waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledWith(
        { type: SIDEKICK_FRAME_CHAT_HERE, path: "/sidekick" },
        "*",
      ),
    );
  });

  it("stays put for a tab it has never seen, and moves for one it has", async () => {
    saveConfig({ ...defaultConfig, url: "wss://instance.example.com/ws", bootstrapToken: "banked" });
    const parent = { postMessage: vi.fn() };
    mount("/sidekick?presentation=sidebar&surface=sidekick-browser", "connected", parent);
    navigated.length = 0;
    // `null` is a tab with no chat of its own: following the tab they came
    // from would be worse than doing nothing.
    window.dispatchEvent(
      new MessageEvent("message", {
        source: parent as unknown as Window,
        origin: "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb",
        data: { type: SIDEKICK_FRAME_SHOW_CHAT, path: null },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(navigated, "nothing to go to means go nowhere").toEqual([]);

    // A path it has seen does move it.
    window.dispatchEvent(
      new MessageEvent("message", {
        source: parent as unknown as Window,
        origin: "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb",
        data: { type: SIDEKICK_FRAME_SHOW_CHAT, path: "/chat/agent/main/aa/abc" },
      }),
    );
    await waitFor(() => expect(navigated).toEqual(["/chat/agent/main/aa/abc"]));
  });

  it("tells the host when it is connected, and asks for nothing while it has credentials", async () => {
    saveConfig({ ...defaultConfig, url: "wss://instance.example.com/ws", bootstrapToken: "banked" });
    const parent = { postMessage: vi.fn() };
    const gateway = mount("/sidekick?presentation=sidebar&surface=sidekick-browser", "connecting", parent);
    gateway.setStatus("connected");
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: SIDEKICK_FRAME_SIGNED_IN }, "*"));
    expect(parent.postMessage).not.toHaveBeenCalledWith({ type: SIDEKICK_FRAME_NEEDS_SIGN_IN }, "*");
  });

  it("says nothing outside the framed side panel", async () => {
    const parent = { postMessage: vi.fn() };
    mount("/chat/main?presentation=compact&surface=sidekick-desktop", "disconnected", parent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("clears banked device tokens on sidekick:sign-in when refresh is true, and never for foreign gateways", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ gatewayReachable: true, gatewayUrl: `wss://${window.location.host}/ws` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const reload = vi.fn();
    try {
      saveConfig({
        ...defaultConfig,
        url: `wss://${window.location.host}/ws`,
        bootstrapToken: "old",
        sidecarToken: "stale-session-token", // secret-scan-ok: test fixture
        sidecarIssuedAtMs: 1_000,
        sidecarExpiresAtMs: 2_000,
      });
      saveDeviceTokenStore({
        deviceId: "panel-dev-1",
        token: "banked-device-token", // secret-scan-ok: test fixture
        role: "operator",
        scopes: ["operator.read"],
      });
      const parent = { postMessage: vi.fn() };
      mount("/sidekick?presentation=sidebar&surface=sidekick-browser", "connected", parent, reload);

      // Foreign gateway seed with refresh: true is dropped without clearing stored tokens.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: parent as unknown as Window,
          origin: "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb",
          data: {
            type: SIDEKICK_FRAME_SIGN_IN,
            url: "wss://evil.example/ws",
            bootstrapToken: "evil-boot",
            refresh: true,
          },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(reload).not.toHaveBeenCalled();
      expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeTruthy();
      expect(loadConfig().sidecarToken).toBe("stale-session-token");

      // Own gateway seed with refresh: true clears banked device and session tokens, writes fresh bootstrap, and reloads.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: parent as unknown as Window,
          origin: "chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb",
          data: {
            type: SIDEKICK_FRAME_SIGN_IN,
            url: `wss://${window.location.host}/ws`,
            bootstrapToken: "fresh-ext-page-boot", // secret-scan-ok: test fixture
            refresh: true,
          },
        }),
      );
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(localStorage.getItem(TOKEN_STORAGE_KEY)).toBeNull();
      const updated = loadConfig();
      expect(updated.bootstrapToken).toBe("fresh-ext-page-boot");
      expect(updated.sidecarToken).toBe("");
      expect(updated.sidecarIssuedAtMs).toBeUndefined();
      expect(updated.sidecarExpiresAtMs).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

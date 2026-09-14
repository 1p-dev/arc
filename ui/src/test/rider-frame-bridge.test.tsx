import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PresentationProvider } from "@/contexts/PresentationContext";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import type { ConnectionStatus } from "@/gateway/types";
import { RiderFrameBridge } from "@/components/rider/RiderFrameBridge";
import { RIDER_FRAME_NEEDS_SIGN_IN, RIDER_FRAME_SIGNED_IN } from "@/lib/rider-frame";
import { defaultConfig, saveConfig } from "@/gateway/settings";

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

function mount(path: string, status: ConnectionStatus, parent: { postMessage: ReturnType<typeof vi.fn> }) {
  const gateway = fakeGateway(status);
  render(
    <MemoryRouter initialEntries={[path]}>
      <PresentationProvider>
        <GatewayContext.Provider value={gateway.client}>
          <RiderFrameBridge parentWindow={parent as unknown as Window} />
        </GatewayContext.Provider>
      </PresentationProvider>
    </MemoryRouter>,
  );
  return gateway;
}

describe("RiderFrameBridge", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("asks the host once for a sign in when the panel has no credentials", async () => {
    const parent = { postMessage: vi.fn() };
    const gateway = mount("/rider?presentation=sidebar&surface=rider-browser", "disconnected", parent);
    await waitFor(() =>
      expect(parent.postMessage).toHaveBeenCalledWith({ type: RIDER_FRAME_NEEDS_SIGN_IN }, "*"),
    );
    gateway.setStatus("connecting");
    gateway.setStatus("disconnected");
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledTimes(1));
  });

  it("tells the host when it is connected, and asks for nothing while it has credentials", async () => {
    saveConfig({ ...defaultConfig, url: "wss://host.example.com/ws", bootstrapToken: "banked" });
    const parent = { postMessage: vi.fn() };
    const gateway = mount("/rider?presentation=sidebar&surface=rider-browser", "connecting", parent);
    gateway.setStatus("connected");
    await waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: RIDER_FRAME_SIGNED_IN }, "*"));
    expect(parent.postMessage).not.toHaveBeenCalledWith({ type: RIDER_FRAME_NEEDS_SIGN_IN }, "*");
  });

  it("says nothing outside the framed side panel", async () => {
    const parent = { postMessage: vi.fn() };
    mount("/chat/main?presentation=compact&surface=rider-desktop", "disconnected", parent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(parent.postMessage).not.toHaveBeenCalled();
  });
});

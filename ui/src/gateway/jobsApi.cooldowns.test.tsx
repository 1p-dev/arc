/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./client";
import { useProviderCooldowns } from "./jobsApi";
import type { ProviderAccountCooldown } from "./providerUsage";
import { GatewayContext } from "./store";

const ACTIVE_COOLDOWN: ProviderAccountCooldown = {
  profileId: "openai-codex:default",
  provider: "openai-codex",
  label: "default",
  until: Date.now() + 60_000,
  reason: "rate-limit",
};

class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  cooldowns: ProviderAccountCooldown[] = [ACTIVE_COOLDOWN];

  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  private statusSubs = new Set<(status: string, error?: string) => void>();

  request = vi.fn(async (method: string) => {
    if (method === "cooldowns.list") {
      return { ok: true, payload: { cooldowns: this.cooldowns } };
    }
    return { ok: true, payload: {} };
  });

  on(event: string, handler: (payload: unknown) => void): () => void {
    let handlers = this.eventSubs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.eventSubs.set(event, handlers);
    }
    handlers.add(handler);
    return () => handlers?.delete(handler);
  }

  onStatus(handler: (status: string, error?: string) => void): () => void {
    this.statusSubs.add(handler);
    return () => this.statusSubs.delete(handler);
  }

  emit(event: string, payload: unknown): void {
    for (const handler of this.eventSubs.get(event) ?? []) handler(payload);
  }
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <GatewayContext.Provider value={gateway as unknown as GatewayClient}>
        {children}
      </GatewayContext.Provider>
    );
  };
}

describe("useProviderCooldowns", () => {
  it("refreshes immediately when a cooldown is cleared", async () => {
    const gateway = new MockGatewayClient();
    const { result } = renderHook(() => useProviderCooldowns(), {
      wrapper: wrapperFor(gateway),
    });

    await waitFor(() => {
      expect(result.current[ACTIVE_COOLDOWN.profileId]).toEqual(ACTIVE_COOLDOWN);
    });

    gateway.cooldowns = [];
    act(() => {
      gateway.emit("cooldowns.changed", {
        type: "cleared",
        profileId: ACTIVE_COOLDOWN.profileId,
        provider: ACTIVE_COOLDOWN.provider,
      });
    });

    await waitFor(() => {
      expect(result.current).toEqual({});
    });
    expect(gateway.request).toHaveBeenCalledTimes(2);
  });
});

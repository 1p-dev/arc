/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import type { ProviderUsageSummary } from "@/gateway/providerUsage";

const state = vi.hoisted(() => ({
  gateway: null as GatewayClient | null,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway?.status ?? "disconnected", error: null }),
}));

import { useProviderUsage } from "@/gateway/jobsApi";

function UsageConsumer({ label }: { label: string }) {
  const { data, loading } = useProviderUsage();
  return <p>{loading ? `${label}: loading` : `${label}: ${data?.providers[0]?.displayName}`}</p>;
}

describe("useProviderUsage", () => {
  beforeEach(() => {
    const summary: ProviderUsageSummary = {
      updatedAt: Date.now(),
      providers: [{ provider: "anthropic", displayName: "Claude", windows: [] }],
    };
    state.gateway = {
      status: "connected",
      request: vi.fn(async () => ({ ok: true, payload: summary })),
      onStatus: vi.fn(() => () => {}),
    } as unknown as GatewayClient;
  });

  it("shares one request and one store publication across mounted consumers", async () => {
    render(
      <>
        <UsageConsumer label="Header" />
        <UsageConsumer label="Commands" />
      </>,
    );

    expect(await screen.findByText("Header: Claude")).toBeInTheDocument();
    expect(screen.getByText("Commands: Claude")).toBeInTheDocument();
    expect(state.gateway!.request).toHaveBeenCalledTimes(1);
    expect(state.gateway!.onStatus).toHaveBeenCalledTimes(1);
  });
});

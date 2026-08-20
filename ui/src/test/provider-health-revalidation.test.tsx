/** @vitest-environment jsdom */

/**
 * Provider health revalidates without blanking.
 *
 * The operator hit this live: testing one account made another card's error
 * vanish and come back, and the list jumped as that card shrank and regrew.
 * The cause was a `setData(null)` on the shared refresh signal -- every
 * surface reading provider health lost its issues at once and got them back a
 * request later, while the truth being reported had not changed at all.
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";

const state = vi.hoisted(() => ({
  gateway: null as GatewayClient | null,
  healthCalls: 0,
  releaseSecond: null as ((value: unknown) => void) | null,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway?.status ?? "disconnected", error: null }),
}));

import { useProviderHealth } from "@/gateway/jobsApi";
import { invalidateProviderUsage } from "@/gateway/providerUsage";

const issue = (title: string) => ({
  updatedAt: Date.now(),
  issues: [
    {
      profileId: "zai:default",
      provider: "zai",
      reason: "billing",
      severity: "error",
      title,
      message: "Top up to keep using this account.",
      action: "add_credits",
    },
  ],
});

function HealthConsumer() {
  const { data } = useProviderHealth();
  const first = data?.issues?.[0];
  return <p>{first ? first.title : "no issues"}</p>;
}

describe("provider health: revalidation keeps what it already knows", () => {
  beforeEach(() => {
    state.healthCalls = 0;
    state.releaseSecond = null;
    // Clear the module-level health cache so each test starts cold.
    invalidateProviderUsage();
    state.gateway = {
      status: "connected",
      request: vi.fn(async (method: string) => {
        if (method !== "providers.health") return { ok: true, payload: {} };
        state.healthCalls += 1;
        if (state.healthCalls === 1) return { ok: true, payload: issue("Balance exhausted") };
        // Hold the second read open so the test can observe the window the
        // operator saw -- the moment a refresh is in flight.
        return await new Promise((resolve) => {
          state.releaseSecond = resolve;
        });
      }),
      onStatus: vi.fn(() => () => {}),
    } as unknown as GatewayClient;
  });

  // The bug, stated as the behaviour: a credential change elsewhere must not
  // empty an issue that is still true.
  it("keeps showing an issue while a refresh triggered elsewhere is in flight", async () => {
    render(<HealthConsumer />);
    expect(await screen.findByText("Balance exhausted")).toBeInTheDocument();

    // What testing another account does: one global refresh signal.
    await act(async () => {
      invalidateProviderUsage();
    });

    await waitFor(() => expect(state.healthCalls).toBe(2));
    expect(screen.getByText("Balance exhausted")).toBeInTheDocument();
    expect(screen.queryByText("no issues")).not.toBeInTheDocument();
  });

  it("replaces the issue once the refresh lands", async () => {
    render(<HealthConsumer />);
    await screen.findByText("Balance exhausted");

    await act(async () => {
      invalidateProviderUsage();
    });
    await waitFor(() => expect(state.releaseSecond).not.toBeNull());
    await act(async () => {
      state.releaseSecond?.({ ok: true, payload: issue("Rate limited") });
    });

    expect(await screen.findByText("Rate limited")).toBeInTheDocument();
  });
});

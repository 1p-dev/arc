import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { PassthroughIndicatorView } from "./PassthroughIndicator";
import {
  normaliseGatewayClients,
  summariseGatewayClients,
  type GatewayClientUsage,
} from "@/lib/gateway-client-usage";

const client = (over: Partial<GatewayClientUsage>): GatewayClientUsage => ({
  tag: "fold",
  activeNow: false,
  callsPerMin: 0,
  hour: { totalTokens: 0, calls: 0 },
  day: { totalTokens: 0, calls: 0 },
  ...over,
});

describe("passthrough indicator", () => {
  it("normalises the gateway response and keeps Fold first", () => {
    expect(
      normaliseGatewayClients({
        clients: [
          {
            tag: "voice",
            activeNow: true,
            callsPerMin: 2,
            hour: { totalTokens: 300, calls: 3 },
            day: { totalTokens: 5_000, calls: 10 },
          },
          {
            tag: "fold",
            callsPerMin: -2,
            hour: null,
            day: { totalTokens: 20, calls: 1 },
          },
          { tag: "  " },
          null,
        ],
      }),
    ).toEqual([
      client({ tag: "fold", day: { totalTokens: 20, calls: 1 } }),
      client({
        tag: "voice",
        activeNow: true,
        callsPerMin: 2,
        hour: { totalTokens: 300, calls: 3 },
        day: { totalTokens: 5_000, calls: 10 },
      }),
    ]);
  });

  it("aggregates active clients and their live call rate", () => {
    expect(
      summariseGatewayClients([
        client({ activeNow: true, callsPerMin: 2, day: { totalTokens: 1_200, calls: 3 } }),
        client({ tag: "voice", activeNow: false, callsPerMin: 9, day: { totalTokens: 800, calls: 2 } }),
      ]),
    ).toEqual({ activeClients: 1, callsPerMinute: 2, dayTokens: 2_000 });
  });

  it("renders after a horizontal divider and expands the original usage detail", () => {
    const onOpenFold = vi.fn();
    render(
      <PassthroughIndicatorView
        onOpenFold={onOpenFold}
        clients={[
          client({
            activeNow: true,
            callsPerMin: 2,
            hour: { totalTokens: 1_200, calls: 3 },
            day: { totalTokens: 5_000, calls: 10 },
          }),
        ]}
      />,
    );

    const region = screen.getByRole("region", { name: "Background service usage" });
    expect(region).toHaveClass("border-t");
    const trigger = screen.getByRole("button", { name: /Background services/i });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("1 active · 2/min")).toBeInTheDocument();

    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Memory indexing")).toBeInTheDocument();
    expect(screen.getByText("Last hour")).toBeInTheDocument();
    expect(screen.getByText("Last 24 hours")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View Fold" }));
    expect(onOpenFold).toHaveBeenCalledOnce();
  });
});

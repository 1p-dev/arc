import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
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
  it("normalises the runtime response and keeps Fold first", () => {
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

  it("shows the usage detail directly, as a tab body rather than a collapsible row", () => {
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

    // The panel is a tab body now, so the tab strip is its header: it no
    // longer collapses behind a trigger of its own, and its detail is on
    // screen as soon as the tab is.
    screen.getByRole("region", { name: "Background service usage" });
    expect(screen.queryByRole("button", { name: /^Background services$/i })).toBeNull();
    expect(screen.getByText("1 active · 2/min")).toBeInTheDocument();

    expect(screen.getByText("Memory indexing")).toBeInTheDocument();
    expect(screen.getByText("Last hour")).toBeInTheDocument();
    expect(screen.getByText("Last 24 hours")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View Fold" }));
    expect(onOpenFold).toHaveBeenCalledOnce();
  });
});

/**
 * Background services used to sit below every provider panel, always on
 * screen and collapsed. It is a tab beside the providers now, so the strip
 * shows its live state and the panel opens only when chosen.
 */
describe("background services tab", () => {
  const layout = readFileSync("src/components/shell/provider-status/ProviderStatusIndicator.tsx", "utf8");

  it("is a tab in the provider strip, not a row under the panels", () => {
    expect(layout).toContain("BACKGROUND_STATUS_TAB_VALUE");
    expect(layout).toMatch(/<TabsTrigger\s+value=\{BACKGROUND_STATUS_TAB_VALUE\}/);
    expect(layout).toMatch(/<TabsContent value=\{BACKGROUND_STATUS_TAB_VALUE\}/);
  });

  // Both of these were wrong on the first attempt and the tab was invisible:
  // the panel was sized for the provider tabs alone, so the extra one sat off
  // the right edge, and selecting it bounced straight back to a provider.
  it("is counted in the panel width, so it is not pushed off the edge", () => {
    expect(layout).toContain("const stripTabCount = tabs.length + 1;");
    expect(layout).toMatch(/stripTabCount \* STATUS_TAB_WIDTH_PX/);
    expect(layout).not.toMatch(/\n\s+tabs\.length \* STATUS_TAB_WIDTH_PX/);
  });

  it("stays selected when chosen", () => {
    expect(layout).toMatch(/selectedTab === BACKGROUND_STATUS_TAB_VALUE/);
  });

  it("polls in the header, so the tab can show live state while closed", () => {
    // Inside the panel it would only run once that tab was open, and the
    // strip's own count would sit at "…" until then.
    expect(layout).toContain("const backgroundClients = useGatewayClients();");
    expect(layout).toContain("<PassthroughTabLabel clients={backgroundClients} />");
  });
});

/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { SystemResourcesChip } from "@/components/system-resources/SystemResourcesChip";

class MockGatewayClient {
  status = "connected";
  error = null;
  snapshot = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["system.resources.status", "system.resources.history", "system.resources.events"],
    events: ["system.resources.pressure"],
  };

  private statusSubs = new Set<(status: string, error?: string) => void>();

  request = vi.fn(async (method: string) => {
    switch (method) {
      case "system.resources.status":
        return {
          ok: true,
          payload: {
            available: true,
            stale: false,
            snapshot: {
              v: 1,
              atMs: Date.now(),
              state: "ok",
              sampleIntervalMs: 10_000,
              cgroupMode: "v2",
              memory: {
                currentBytes: 900_000_000,
                workingSetBytes: 760_000_000,
                limitBytes: 2_000_000_000,
                fraction: 0.38,
              },
              cpu: { percent: 12.2, throttledPercent: 0, cpuLimit: 2 },
              activity: { activeTasks: 0, queuedTasks: 0 },
              topProcesses: [],
              projectedMsToLimit: null,
            },
          },
        };
      case "system.resources.history":
        return { ok: true, payload: { resolution: 0, samples: [] } };
      default:
        return { ok: true, payload: {} };
    }
  });

  on() {
    return () => {};
  }

  onStatus(handler: (status: string, error?: string) => void) {
    this.statusSubs.add(handler);
    return () => {
      this.statusSubs.delete(handler);
    };
  }
}

function renderChip(gateway: MockGatewayClient) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter>
        <SystemResourcesChip />
      </MemoryRouter>
    </GatewayContext.Provider>,
  );
}

describe("SystemResourcesChip", () => {
  // Order matters: the lazy-start flag in monitors/hooks.ts is module-level,
  // so the "renders nothing" case must run before the monitor ever starts.
  it("renders nothing when the gateway lacks the capability (no data)", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["health"], events: [] };
    const { container } = renderChip(gateway);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.firstChild).toBeNull();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("renders the stacked MEM-over-CPU readout once a snapshot arrives", async () => {
    const gateway = new MockGatewayClient();
    const { getByText, getByLabelText } = renderChip(gateway);

    // 760,000,000 bytes -> "725M"; cpu 12.2 -> "12%".
    await waitFor(() => expect(getByText("725M")).toBeTruthy());
    expect(getByText("12%")).toBeTruthy();
    // Healthy values do not blink.
    expect(getByText("725M").className).not.toContain("animate-pulse");
    expect(getByText("12%").className).not.toContain("animate-pulse");
    expect(getByLabelText("System resources")).toBeTruthy();
  });
});

describe("compactBytes", () => {
  it("formats megabytes and gigabytes tersely", async () => {
    const { compactBytes } = await import("@/components/system-resources/SystemResourcesChip");
    expect(compactBytes(760_000_000)).toBe("725M");
    expect(compactBytes(400 * 1024 ** 2)).toBe("400M");
    expect(compactBytes(3.2 * 1024 ** 3)).toBe("3.2G");
    expect(compactBytes(12 * 1024 ** 3)).toBe("12G");
  });
});

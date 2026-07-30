/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { SystemResourcesChip } from "@/components/system-resources/SystemResourcesChip";
import { RollingNumber } from "@/components/system-resources/RollingNumber";
import type { ResourceSnapshot } from "@/monitors/system-resources";

function resourceSnapshot(overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot {
  return {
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
    activity: { activeTasks: 2, queuedTasks: 1 },
    topProcesses: [],
    projectedMsToLimit: null,
    ...overrides,
  };
}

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
  private eventSubs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string) => {
    switch (method) {
      case "system.resources.status":
        return {
          ok: true,
          payload: {
            available: true,
            stale: false,
            agentsRunning: 4,
            snapshot: resourceSnapshot(),
          },
        };
      case "system.resources.history":
        return { ok: true, payload: { resolution: 0, samples: [] } };
      default:
        return { ok: true, payload: {} };
    }
  });

  on(event: string, handler: (payload: unknown) => void) {
    let handlers = this.eventSubs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.eventSubs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  onStatus(handler: (status: string, error?: string) => void) {
    this.statusSubs.add(handler);
    return () => {
      this.statusSubs.delete(handler);
    };
  }

  emit(event: string, payload: unknown) {
    for (const handler of this.eventSubs.get(event) ?? []) handler(payload);
  }
}

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current route">{location.pathname}{location.search}</output>;
}

function renderChip(gateway: MockGatewayClient) {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter>
        <SystemResourcesChip activeJobs={3} scheduledTasks={7} />
        <LocationProbe />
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
    const { queryByLabelText } = renderChip(gateway);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queryByLabelText("System resources")).toBeNull();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("renders memory amount and memory percentage inside the compact button", async () => {
    const gateway = new MockGatewayClient();
    const { getByText, getByLabelText, getByRole, queryByText } = renderChip(gateway);

    // 760,000,000 bytes -> "725M"; memory fraction 0.38 -> "38%".
    await waitFor(() => expect(getByText("725M")).toBeTruthy());
    expect(getByText("38%")).toBeTruthy();
    expect(queryByText("12%")).toBeNull();
    // Healthy values do not blink.
    expect(getByText("725M").className).not.toContain("animate-pulse");
    expect(getByText("38%").className).not.toContain("animate-pulse");
    const resourceButton = getByLabelText("System resources");
    expect(resourceButton.className).toContain("topbar-frost");
    expect(resourceButton.className).not.toContain("automation-glow");

    const activeJobsButton = getByLabelText("Open 3 active jobs");
    expect(activeJobsButton.className).toContain("-right-3.5");
    expect(activeJobsButton.className).toContain("-top-3.5");
    const activeJobsBadge = activeJobsButton.querySelector<HTMLElement>(".automation-glow");
    expect(activeJobsBadge).toBeTruthy();
    expect(activeJobsBadge?.className).toContain("bg-white");
    expect(activeJobsBadge?.className).toContain("text-[hsl(var(--brand-950))]");
    expect(activeJobsBadge?.style.getPropertyValue("--auto-glow")).toBe("var(--primary)");
    fireEvent.click(activeJobsButton);
    expect(getByLabelText("Current route").textContent).toBe("/jobs?view=active");

    act(() => {
      gateway.emit("system.resources.pressure", {
        snapshot: resourceSnapshot({ atMs: Date.now() + 10_000, state: "high" }),
        previous: "ok",
      });
    });
    await waitFor(() => {
      expect(resourceButton.className).toContain("alert-bell-flash");
      expect(resourceButton.className).toContain("bg-destructive");
    });

    fireEvent.click(resourceButton);
    await waitFor(() => {
      expect(resourceButton.className).not.toContain("alert-bell-flash");
    });
    expect(getByText("Commands")).toBeTruthy();
    expect(getByText("2 active · 1 queued")).toHaveAttribute("title", "2 active, 1 queued");
    expect(getByText("Agents running")).toBeTruthy();
    expect(getByText("4")).toBeTruthy();
    expect(getByText("Jobs")).toBeTruthy();
    expect(getByText("3 active")).toBeTruthy();
    expect(getByText("Scheduled tasks")).toBeTruthy();
    expect(getByText("7 enabled")).toBeTruthy();

    fireEvent.click(getByRole("button", { name: /Jobs 3 active/ }));
    expect(getByLabelText("Current route").textContent).toBe("/jobs?view=active");

    fireEvent.click(resourceButton);
    fireEvent.click(getByRole("button", { name: /Scheduled tasks 7 enabled/ }));
    expect(getByLabelText("Current route").textContent).toBe("/cron");

    await waitFor(() => {
      expect(resourceButton.className).not.toContain("alert-bell-flash");
      expect(resourceButton.className).toContain("bg-destructive");
    });
  });
});

describe("RollingNumber", () => {
  it("rolls the previous value out and the next value in", () => {
    const { getByText, queryByText, rerender } = render(
      <RollingNumber value="725M" />,
    );

    expect(getByText("725M").className).not.toContain("resource-number-roll-in");

    rerender(<RollingNumber value="740M" />);
    expect(getByText("725M").className).toContain("resource-number-roll-out");
    expect(getByText("740M").className).toContain("resource-number-roll-in");

    fireEvent.animationEnd(getByText("740M"));
    expect(queryByText("725M")).toBeNull();
    expect(getByText("740M")).toBeTruthy();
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

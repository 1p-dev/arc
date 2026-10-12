/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { SystemResourcesChip } from "@/components/system-resources/SystemResourcesChip";
import { LocationProbe, MockGatewayClient, resourceSnapshot } from "./system-resources-fixtures";

/**
 * The resources chip's `readout` variant (planning/ui-shell B16, B31): the
 * segment the status corner's pill shows. Its own file because the resources
 * monitor is module-level and keeps the pressure state the chip's main test
 * drives it into.
 */
afterEach(() => {
  cleanup();
});

describe("SystemResourcesChip readout", () => {
  // The corner's segment (planning/ui-shell B16, B31): the cpu glyph, the
  // memory amount and the muted percent in one row, the same panel below,
  // and the active-jobs badge kept at the segment's top right as the mock's
  // 16px badge inside a 24px hit area.
  it("renders the glyph, the amount and the muted percent as a segment, with the badge and its hit area", async () => {
    const gateway = new MockGatewayClient();
    const { getByText, getByLabelText, findByText } = render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <div data-pill>
            <SystemResourcesChip variant="readout" activeJobs={3} scheduledTasks={7} />
          </div>
          <LocationProbe />
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(getByText("725 MB")).toBeTruthy());
    const wrapper = document.querySelector<HTMLElement>("[data-shell-corner-readout='resources']")!;
    expect(wrapper).not.toBeNull();
    // The wrapper is the pill's child, for the pill's edges; the trigger
    // inside inherits its rounding and takes the segment's padding.
    expect(wrapper.parentElement?.hasAttribute("data-pill")).toBe(true);
    expect(wrapper.className).toContain("relative");
    expect(wrapper.className).toContain("h-full");
    const trigger = getByLabelText("System resources");
    expect(trigger.parentElement).toBe(wrapper);
    for (const cls of ["h-full", "gap-[7px]", "pl-[var(--seg-pl,11px)]", "pr-[var(--seg-pr,11px)]", "text-xs", "font-medium", "tabular-nums", "hover:bg-accent", "rounded-[inherit]"]) {
      expect(trigger.className, cls).toContain(cls);
    }
    expect(trigger.className).not.toContain("topbar-frost");
    expect(trigger.className).not.toContain("rounded-full");
    expect(trigger.className).not.toContain("opacity-");
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(getByText("725 MB").className).toContain("text-foreground");
    const percent = getByText("38%");
    expect(percent.className).toContain("text-muted-foreground");
    expect(percent.className).toContain("font-normal");

    const activeJobsButton = getByLabelText("Open 3 active jobs");
    expect(activeJobsButton.parentElement).toBe(wrapper);
    for (const cls of ["-top-[7px]", "-right-[7px]", "h-6", "w-6"]) {
      expect(activeJobsButton.className, cls).toContain(cls);
    }
    const badge = activeJobsButton.querySelector<HTMLElement>(".spin-glow-ring")?.parentElement ?? null;
    expect(badge).not.toBeNull();
    for (const cls of ["h-4", "min-w-4", "text-[10px]", "font-semibold", "leading-4", "bg-primary", "text-primary-foreground"]) {
      expect(badge!.className, cls).toContain(cls);
    }
    expect(badge!.textContent).toBe("3");
    fireEvent.click(activeJobsButton);
    expect(getByLabelText("Current route").textContent).toBe("/jobs/view/active?scope=all");

    // The same panel, hanging below the segment with its rounding kept and
    // the corner's nub (B45). The content is not a clipping scroller, which
    // would hide the nub Radix draws just outside it; the scroller is inside,
    // clipped to the panel's rounding.
    fireEvent.click(trigger);
    expect(await findByText("Agents running")).toBeTruthy();
    const panel = document.querySelector<HTMLElement>("[data-header-popover]")!;
    expect(panel.hasAttribute("data-shell-corner")).toBe(true);
    expect(panel.className).not.toContain("rounded-t-none");
    expect(panel.querySelector("[data-popup-arrow]")).not.toBeNull();
    expect(panel.className).not.toMatch(/\boverflow-(hidden|auto|y-auto)\b/);
    const scroller = panel.firstElementChild as HTMLElement;
    for (const cls of ["overflow-y-auto", "rounded-[inherit]", "max-h-[calc(100vh-5rem)]"]) {
      expect(scroller.className, cls).toContain(cls);
    }
    expect(trigger.getAttribute("data-state")).toBe("open");

    // Pressure fills the segment red as it fills the round trigger, and the
    // fill is the whole alert: no ripple standing outside the segment as a
    // square over the round pill, no pulse dimming its text (ruling 4).
    act(() => {
      gateway.emit("system.resources.pressure", {
        snapshot: resourceSnapshot({ atMs: Date.now() + 10_000, state: "high" }),
        previous: "ok",
      });
    });
    await waitFor(() => {
      expect(trigger.className).toContain("bg-destructive");
      expect(trigger.className).toContain("text-destructive-foreground");
      expect(trigger.className).not.toContain("hover:bg-accent");
    });
    expect(trigger.querySelector("[data-alert-ripple]")).toBeNull();
    expect(trigger.innerHTML).not.toContain("alert-text-pulse");
    expect(trigger.innerHTML).not.toContain("animate-pulse");
  });
});


describe("segmentBytes", () => {
  it("formats the corner readout's amount the way the mock writes it", async () => {
    const { segmentBytes } = await import("@/components/system-resources/SystemResourcesChip");
    expect(segmentBytes(760_000_000)).toBe("725 MB");
    expect(segmentBytes(400 * 1024 ** 2)).toBe("400 MB");
    expect(segmentBytes(2.1 * 1024 ** 3)).toBe("2.1 GB");
    expect(segmentBytes(12 * 1024 ** 3)).toBe("12 GB");
  });
});

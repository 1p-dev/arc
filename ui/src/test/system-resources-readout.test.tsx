/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { SystemResourcesChip } from "@/components/system-resources/SystemResourcesChip";
import { MockGatewayClient, resourceSnapshot } from "./system-resources-fixtures";

/**
 * The resources chip's `readout` variant (private-repo/1p/plans/ui-shell/ B16, B31): the
 * segment the status corner's pill shows. Its own file because the resources
 * monitor is module-level and keeps the pressure state the chip's main test
 * drives it into.
 */
afterEach(() => {
  cleanup();
});

describe("SystemResourcesChip readout", () => {
  // The corner's segment (private-repo/1p/plans/ui-shell/ B16, B31): the cpu glyph, the
  // memory amount and the muted percent in one row and the same panel below.
  // No active-jobs badge (B67): the running count is the jobs segment's.
  it("renders the glyph, the amount and the muted percent as a segment, with no badge", async () => {
    const gateway = new MockGatewayClient();
    const { getByText, getByLabelText, findByText, queryByLabelText } = render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter>
          <div data-pill>
            <SystemResourcesChip variant="readout" activeJobs={3} scheduledTasks={7} />
          </div>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(getByText("725 MB")).toBeTruthy());
    // The trigger is the pill's own child, as the providers segment is, so
    // it takes the pill's hairline, end rounding and end padding itself: the
    // wrapper it had held the badge.
    const trigger = getByLabelText("System resources");
    expect(trigger.getAttribute("data-shell-corner-readout")).toBe("resources");
    expect(trigger.parentElement?.hasAttribute("data-pill")).toBe(true);
    for (const cls of ["h-full", "gap-[7px]", "pl-[var(--seg-pl,11px)]", "pr-[var(--seg-pr,11px)]", "text-xs", "font-medium", "tabular-nums", "hover:bg-accent", "relative", "shrink-0"]) {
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

    // 3 jobs run, and the segment says nothing of them: no badge, no ring.
    expect(queryByLabelText(/active job/i)).toBeNull();
    expect(document.querySelector(".spin-glow-ring")).toBeNull();
    expect(document.querySelector("[data-pill]")!.children).toHaveLength(1);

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

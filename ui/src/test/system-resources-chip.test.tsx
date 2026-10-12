/** @vitest-environment jsdom */

import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { SystemResourcesChip } from "@/components/system-resources/SystemResourcesChip";
import { RollingNumber } from "@/components/system-resources/RollingNumber";
import { accessibleText } from "./accessible-name";
import { LocationProbe, MockGatewayClient, resourceSnapshot } from "./system-resources-fixtures";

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
  it("renders nothing when the runtime lacks the capability (no data)", async () => {
    const gateway = new MockGatewayClient();
    gateway.features = { methods: ["health"], events: [] };
    const { queryByLabelText } = renderChip(gateway);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(queryByLabelText("System resources")).toBeNull();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("renders memory amount and memory percentage inside the compact button", async () => {
    const gateway = new MockGatewayClient();
    const { getByText, getByLabelText, getByRole, getAllByRole, queryByText } = renderChip(gateway);

    // 760,000,000 bytes -> "725M"; memory fraction 0.38 -> "38%".
    await waitFor(() => expect(getByText("725M")).toBeTruthy());
    expect(getByText("38%")).toBeTruthy();
    expect(queryByText("12%")).toBeNull();
    // Healthy values do not blink.
    expect(getByText("725M").className).not.toContain("alert-text-pulse");
    expect(getByText("38%").className).not.toContain("alert-text-pulse");
    // The round trigger is the floating corner's (planning/ui-shell, B21) on
    // the floating row's one surface (.shell-float, B34) as a 32px circle;
    // the bar's frost button went with the bar (B1 as overturned).
    const resourceButton = getByLabelText("System resources");
    for (const cls of ["shell-float", "w-8", "text-foreground"]) {
      expect(resourceButton.className, cls).toContain(cls);
    }
    expect(resourceButton.className).not.toContain("topbar-frost");
    expect(resourceButton.className).not.toContain("automation-glow");
    expect(resourceButton.querySelector("[data-testid='header-selected-caret']")).toBeNull();
    // The form a phone shows (the corner leaves the pill out there), so a
    // finger gets about 44px around the 32px circle.
    expect(resourceButton.querySelector("[data-shell-touch-reach]")).not.toBeNull();

    // The badge's 20px pill sits 6px inside its 32px hit area, 4px above the
    // circle, and -right-3 keeps its overhang short of the next control.
    const activeJobsButton = getByLabelText("Open 3 active jobs");
    expect(activeJobsButton.className).toContain("-right-3");
    expect(activeJobsButton.className).not.toContain("-right-3.5");
    expect(activeJobsButton.className).toContain("-top-2.5");
    // The badge's glow is the compositor-only ring, never the page-repainting
    // automation-glow: this badge is lit on every page whenever a job runs.
    const activeJobsRing = activeJobsButton.querySelector<HTMLElement>(".spin-glow-ring");
    expect(activeJobsRing).toBeTruthy();
    const activeJobsBadge = activeJobsRing?.parentElement ?? null;
    expect(activeJobsBadge?.className).toContain("bg-primary");
    expect(activeJobsBadge?.className).toContain("text-primary-foreground");
    // A pill and a circle: round, not the global squircle.
    expect(activeJobsBadge?.className).toContain("[corner-shape:round]");
    expect(activeJobsBadge?.className).not.toContain("automation-glow");
    expect(activeJobsBadge?.style.getPropertyValue("--spin-glow")).toBe("var(--primary)");
    fireEvent.click(activeJobsButton);
    expect(getByLabelText("Current route").textContent).toBe("/jobs/view/active?scope=all");

    act(() => {
      gateway.emit("system.resources.pressure", {
        snapshot: resourceSnapshot({ atMs: Date.now() + 10_000, state: "high" }),
        previous: "ok",
      });
    });
    // The alert rings the circle and pulses its figures, each a finite
    // animation (B50): the ring is its own span, keyed on the alert so a new
    // or changed one replays it, never the control's looping ::after.
    const ripple = () => resourceButton.querySelector<HTMLElement>("[data-alert-ripple]");
    await waitFor(() => {
      expect(ripple()).not.toBeNull();
      expect(resourceButton.className).toContain("bg-destructive");
    });
    expect(ripple()!.className).toBe("alert-bell-ripple");
    expect(ripple()).toHaveAttribute("aria-hidden", "true");
    expect(resourceButton.className).not.toContain("alert-bell-flash");
    expect(resourceButton.innerHTML).not.toContain("animate-pulse");
    const firstRipple = ripple();

    // A changed alert (high -> critical pressure) replays it: a new element.
    act(() => {
      gateway.emit("system.resources.pressure", {
        snapshot: resourceSnapshot({ atMs: Date.now() + 20_000, state: "critical" }),
        previous: "high",
      });
    });
    await waitFor(() => expect(ripple()).not.toBe(firstRipple));
    expect(ripple()).not.toBeNull();

    fireEvent.click(resourceButton);
    await waitFor(() => {
      expect(ripple()).toBeNull();
    });
    expect(getByText("Commands")).toBeTruthy();
    expect(getByText("2 active · 1 queued")).toHaveAttribute("title", "2 active, 1 queued");
    expect(getByText("Agents running")).toBeTruthy();
    expect(getByText("4")).toBeTruthy();
    expect(getByText("Jobs")).toBeTruthy();
    expect(getByText("3 active")).toBeTruthy();
    expect(getByText("Scheduled tasks")).toBeTruthy();
    expect(getByText("7 enabled")).toBeTruthy();
    expect(getByText(/3 tabs · 6 processes/)).toBeTruthy();
    expect(getByText("512.0 MB protected")).toBeTruthy();

    // Every row the panel offers, read off ONE role sweep and asserted as data. Twelve
    // separate `getByRole(..., { name })` calls cost 1.35 s here (see accessibleText);
    // this also pins that there are eleven rows and no twelfth, which nine separate
    // href assertions never did.
    const linkRows = () =>
      getAllByRole("link").map(
        (el) => [accessibleText(el), el.getAttribute("href")] as const,
      );
    const linkNamed = (name: string) => {
      const hits = getAllByRole("link").filter((el) => accessibleText(el) === name);
      expect(hits, `links named "${name}"`).toHaveLength(1);
      return hits[0];
    };

    expect(linkRows()).toEqual([
      ["Resources", "/admin/resources"],
      ["Memory 724.8 MB / 1.86 GB · 38%", "/admin/resources#memory"],
      ["CPU 12% 2 cores", "/admin/resources#cpu"],
      ["Disk 42% used · 10.80 GB free", "/admin/resources#disk"],
      [
        "Managed browsers 3 tabs · 6 processes · 400.5 MB private",
        "/admin/resources#browser-processes",
      ],
      [
        "Commands 2 active · 1 queued 512.0 MB protected",
        "/manage/active-agents/by-project?scope=all",
      ],
      ["Agents running 4", "/manage/active-agents/by-project?scope=all"],
      ["Jobs 3 active", "/jobs/view/active?scope=all"],
      ["Scheduled tasks 7 enabled", "/cron?scope=all"],
      ["Top processes chrome 51 171.7 MB", "/admin/resources#top-processes"],
      ["Open Resources page →", "/admin/resources"],
    ]);

    // One query through the real accessible-name algorithm, so the table above cannot
    // quietly drift from the name a screen reader would compute.
    expect(getByRole("link", { name: /Memory 724\.8 MB \/ 1\.86 GB/ })).toHaveAttribute(
      "href",
      "/admin/resources#memory",
    );

    fireEvent.click(linkNamed("Jobs 3 active"));
    expect(getByLabelText("Current route").textContent).toBe("/jobs/view/active?scope=all");

    fireEvent.click(resourceButton);
    fireEvent.click(linkNamed("Scheduled tasks 7 enabled"));
    expect(getByLabelText("Current route").textContent).toBe("/cron?scope=all");

    fireEvent.click(resourceButton);
    fireEvent.click(linkNamed("Managed browsers 3 tabs · 6 processes · 400.5 MB private"));
    expect(getByLabelText("Current route").textContent).toBe(
      "/admin/resources#browser-processes",
    );

    // Acknowledged, the button stays red and still.
    await waitFor(() => {
      expect(ripple()).toBeNull();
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

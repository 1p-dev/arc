/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  InboxPriorityMarker,
  resolveInboxPriorityLevel,
  resolveInboxPrioritySpec,
} from "./InboxPriorityMarker";
import { clearArcLiveGlobals, runArcLiveScripts } from "@/components/apps/arc-live.test-helpers";

describe("InboxPriorityMarker", () => {
  afterEach(() => {
    clearArcLiveGlobals();
  });

  it("resolves precedence consistently: info -> urgent -> high -> low -> normal", () => {
    expect(resolveInboxPriorityLevel({ isInfo: true, urgency: "urgent", priority: "high" })).toBe("info");
    expect(resolveInboxPriorityLevel({ urgency: "urgent", priority: "high" })).toBe("urgent");
    expect(resolveInboxPriorityLevel({ urgency: "critical", priority: "normal" })).toBe("urgent");
    expect(resolveInboxPriorityLevel({ urgency: "normal", priority: "high" })).toBe("high");
    expect(resolveInboxPriorityLevel({ urgency: "fyi", priority: "normal" })).toBe("low");
    expect(resolveInboxPriorityLevel({ urgency: "normal", priority: "low" })).toBe("low");
    expect(resolveInboxPriorityLevel({ urgency: "normal", priority: "normal" })).toBe("normal");
    expect(resolveInboxPriorityLevel({})).toBe("normal");
  });

  it("omits the compact icon slot for Info entries and renders distinct Lucide markers for every priority", () => {
    const infoView = render(<InboxPriorityMarker isInfo variant="icon" />);
    expect(infoView.container.firstChild).toBeNull();
    infoView.unmount();

    const urgentView = render(<InboxPriorityMarker urgency="urgent" priority="high" variant="icon" />);
    const urgentEl = screen.getByLabelText("Urgent priority");
    expect(urgentEl.getAttribute("data-inbox-priority")).toBe("urgent");
    expect(urgentEl.querySelector("svg")).not.toBeNull();
    urgentView.unmount();

    const highView = render(<InboxPriorityMarker priority="high" variant="chip" />);
    const highEl = screen.getByLabelText("High priority");
    expect(highEl.getAttribute("data-inbox-priority")).toBe("high");
    expect(highEl.textContent).toBe("High");
    expect(highEl.querySelector("svg")).not.toBeNull();
    highView.unmount();

    expect(resolveInboxPrioritySpec({ priority: "normal" }).boxed).toBe(false);
    expect(resolveInboxPrioritySpec({ priority: "high" }).boxed).toBe(true);
  });

  it("matches Live arc's ArcLiveDom.priorityLevel and priorityMarker across every level", () => {
    runArcLiveScripts(["dom.js"]);
    const dom = (window as unknown as {
      ArcLiveDom: {
        priorityLevel: (input: Record<string, unknown>) => string;
        priorityMarker: (input: Record<string, unknown>, opts?: { variant?: string }) => HTMLElement | null;
      };
    }).ArcLiveDom;

    const cases = [
      { isInfo: true, urgency: "urgent", priority: "high" },
      { urgency: "urgent", priority: "high" },
      { urgency: "critical", priority: "normal" },
      { urgency: "normal", priority: "high" },
      { urgency: "normal", priority: "normal" },
      { urgency: "normal", priority: "low" },
      { urgency: "fyi", priority: "normal" },
    ];

    for (const c of cases) {
      const expected = resolveInboxPriorityLevel(c);
      expect(dom.priorityLevel(c)).toBe(expected);
      const compact = dom.priorityMarker(c);
      if (expected === "info") {
        expect(compact).toBeNull();
      } else {
        expect(compact?.getAttribute("data-inbox-priority")).toBe(expected);
        expect(compact?.querySelector("svg")).not.toBeNull();
      }
      const chip = dom.priorityMarker(c, { variant: "chip" });
      expect(chip?.getAttribute("data-inbox-priority")).toBe(expected);
      expect(chip?.textContent).toBe(resolveInboxPrioritySpec(c).label);
    }
  });
});

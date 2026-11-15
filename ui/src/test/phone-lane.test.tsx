/** @vitest-environment jsdom */
// The phone's floating lane holds the open chat's controls between the sidebar icon and the status corner
// (private-repo/1p/plans/ui-shell/ B48, ui/src/components/shell/phone-lane.ts). The layout is measured in a browser by
// ui/e2e/mobile-thread-bands.spec.ts; this pins the corner's rule for giving way, fast, with the boxes stubbed:
//
// - no lane (the desktop, Admin, outside Layout) or an empty one (a page with no chat): the corner shows everything;
// - the corner keeps only the bell and the chevron once its full set would come within the gap of the controls, and
//   shows everything again when the lane widens, judged on its full width, not on the narrower one it gives way to;
// - a change to the widgets it would show forgets the remembered width and measures again;
// - Layout provides the slot only while the phone's floating row is on screen, at the lane's left clearance.

import { readFileSync } from "node:fs";
import path from "node:path";
import { useRef, useState, type ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_LANE_GAP_PX, PhoneLaneSlotContext, usePhoneLaneCornerLean } from "@/components/shell/phone-lane";

type Rect = { left: number; width: number };
const rects = new Map<string, Rect>();
const observers = new Set<{ notify: () => void }>();

beforeEach(() => {
  rects.clear();
  observers.clear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const key = this.dataset.box ?? "";
    // The corner's width follows what it shows: its full set, or the bell and the chevron alone.
    const lean = this.hasAttribute("data-shell-corner-lean");
    const r = rects.get(lean ? `${key}:lean` : key) ?? rects.get(key) ?? { left: 0, width: 0 };
    return { left: r.left, right: r.left + r.width, width: r.width, top: 10, bottom: 42, height: 32, x: r.left, y: 10, toJSON: () => r } as DOMRect;
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly entry: { notify: () => void };
      constructor(callback: () => void) {
        this.entry = { notify: callback };
        observers.add(this.entry);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.entry);
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What a resize does: every observer measures again. */
function resize() {
  act(() => {
    for (const observer of [...observers]) observer.notify();
  });
}

function Corner({ items }: { items: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const lean = usePhoneLaneCornerLean(rootRef, items);
  return <div ref={rootRef} data-box="corner" data-testid="corner" data-shell-corner-lean={lean ? "" : undefined} />;
}

function Lane({ children, controls = true }: { children: ReactNode; controls?: boolean }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <PhoneLaneSlotContext.Provider value={slot}>
      <div data-box="row">
        <div ref={setSlot} data-box={controls ? "slot" : "empty"} />
      </div>
      {children}
    </PhoneLaneSlotContext.Provider>
  );
}

const lean = () => screen.getByTestId("corner").hasAttribute("data-shell-corner-lean");

/** A 320px phone: the controls 50px in and 94px wide (three 26px triggers in their pill), the corner 12px in. */
function phone({ cornerFull, cornerLean = 64 }: { cornerFull: number; cornerLean?: number }) {
  rects.set("slot", { left: 50, width: 94 });
  rects.set("corner", { left: 308 - cornerFull, width: cornerFull });
  rects.set("corner:lean", { left: 308 - cornerLean, width: cornerLean });
}

describe("the status corner in the phone's lane", () => {
  it("shows everything with no lane, and with a lane that holds no controls", () => {
    phone({ cornerFull: 260 });
    render(<Corner items="a b c" />);
    expect(lean()).toBe(false);
    cleanup();
    render(
      <Lane controls={false}>
        <Corner items="a b c" />
      </Lane>,
    );
    expect(lean()).toBe(false);
  });

  it("shows everything while its full set stays the gap clear of the controls", () => {
    // The controls end at 144; a 156px corner (two rounds, the bell, the chevron) starts at 152: 8px clear.
    phone({ cornerFull: 308 - 144 - PHONE_LANE_GAP_PX });
    render(
      <Lane>
        <Corner items="providers resources" />
      </Lane>,
    );
    expect(lean()).toBe(false);
  });

  it("keeps only the bell and the chevron where its full set would reach the controls, and stays so", () => {
    phone({ cornerFull: 308 - 144 - PHONE_LANE_GAP_PX + 1 });
    render(
      <Lane>
        <Corner items="providers resources notes" />
      </Lane>,
    );
    expect(lean()).toBe(true);
    // Narrower now, it would fit; it is judged on the full width it gives way from, so it does not flap back.
    resize();
    expect(lean()).toBe(true);
  });

  it("shows everything again once the lane is wide enough for its full set", () => {
    phone({ cornerFull: 200 });
    render(
      <Lane>
        <Corner items="providers resources notes" />
      </Lane>,
    );
    expect(lean()).toBe(true);
    // A 430px phone: the corner's right edge moves out by 110px, its full set now clear of the controls.
    rects.set("corner", { left: 418 - 200, width: 200 });
    rects.set("corner:lean", { left: 418 - 64, width: 64 });
    resize();
    expect(lean()).toBe(false);
  });

  it("measures again when the widgets it would show change", () => {
    phone({ cornerFull: 200 });
    const { rerender } = render(
      <Lane>
        <Corner items="providers resources notes" />
      </Lane>,
    );
    expect(lean()).toBe(true);
    // A widget unticked: the full set is now 156px, which fits; the remembered 200 is forgotten.
    rects.set("corner", { left: 308 - 156, width: 156 });
    rerender(
      <Lane>
        <Corner items="providers resources" />
      </Lane>,
    );
    resize();
    expect(lean()).toBe(false);
  });
});

describe("the phone frame's lane slot", () => {
  const shell = readFileSync(path.resolve(__dirname, "../mobile/PhoneShell.tsx"), "utf8");
  const row = readFileSync(path.resolve(__dirname, "../mobile/TopRow.tsx"), "utf8");

  it("is provided only while the frame's top row is on screen", () => {
    expect(shell).toContain("<PhoneLaneSlotContext.Provider value={topRow ? laneSlot : null}>");
    expect(shell).toContain("onLaneSlot={setLaneSlot}");
  });

  it("stands in the top row, at the lane's left clearance", () => {
    const slot = row.slice(row.indexOf("data-shell-phone-lane-slot") - 200, row.indexOf("data-shell-phone-lane-slot") + 300);
    expect(slot).toContain("ref={onLaneSlot}");
    expect(slot).toContain('className="pointer-events-none absolute z-50 flex h-8 items-center"');
    expect(slot).toContain("left: `${SHELL_PHONE_ROW_CLEAR_PX}px`, top: SHELL_PHONE_ROW_INSET_PX");
  });
});

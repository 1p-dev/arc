/** @vitest-environment jsdom */
// The phone's top row holds the open chat's controls between the Menu's icon and the status corner
// (private-repo/1p/plans/ui-shell/ B48, ui/src/components/shell/phone-lane.ts). The layout is measured in a browser by
// ui/e2e/mobile-thread-bands.spec.ts; this pins, fast:
//
// - the frame provides the slot only while the phone's top row is on screen, at the lane's left clearance;
// - nothing measures the row any more: the phone's corner is the bell alone (private-repo/1p/plans/mobile-shell/,
//   section 04; Frank, 2026-11-15), so it never has to give way to the controls.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.resolve(__dirname, "..", file), "utf8");

describe("the status corner beside the chat's controls", () => {
  it("is the bell alone on a phone, so nothing measures the row or gives way", () => {
    const lane = read("components/shell/phone-lane.ts");
    expect(lane).not.toContain("usePhoneLaneCornerLean");
    expect(lane).not.toContain("ResizeObserver");
    for (const file of ["components/shell/ShellCorner.tsx", "mobile/PhoneCorner.tsx", "mobile/TopRow.tsx"]) {
      expect(read(file), file).not.toContain("data-shell-corner-lean");
    }
  });
});

describe("the phone frame's lane slot", () => {
  const shell = read("mobile/PhoneShell.tsx");
  const row = read("mobile/TopRow.tsx");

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

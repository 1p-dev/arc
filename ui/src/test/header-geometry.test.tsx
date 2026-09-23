import { readFileSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { HeaderSelectedCaret } from "@/components/HeaderSelectedCaret";
import {
  HEADER_ICON_BUTTON_PX,
  HEADER_POPOVER_SIDE_OFFSET,
  TOPBAR_HEIGHT_PX,
  headerNubPopoverSideOffset,
} from "@/lib/header-popover";

// The global top bar is 52px (operator, 2026-09-23; it was 64px). The height
// has one CSS owner, `--topbar-height`; the popover offsets are numbers Radix
// needs, so they are derived from a JS mirror that this file pins to the CSS.

const src = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(src, rel), "utf8");

describe("top bar height", () => {
  it("is 52px in the token every header surface reads", () => {
    const match = read("styles/figma-tokens.css").match(/--topbar-height:\s*(\d+)px;/);
    expect(match?.[1]).toBe("52");
  });

  it("has a JS mirror that matches the CSS token", () => {
    const match = read("styles/figma-tokens.css").match(/--topbar-height:\s*(\d+)px;/);
    expect(Number(match?.[1])).toBe(TOPBAR_HEIGHT_PX);
  });

  it("is read from the token by the header and everything anchored under it", () => {
    // A literal height in any of these would leave it behind the next change.
    expect(read("components/Layout.tsx")).toContain("h-[var(--topbar-height)]");
    expect(read("components/HeaderMenuScrim.tsx")).toContain("top-[var(--topbar-height)]");
    expect(read("components/mobile/MobileSidebarDrawer.tsx")).toContain("var(--topbar-height)");
    expect(read("site-assist/SiteAssistPanel.tsx")).toContain('"var(--topbar-height)"');
    expect(read("site-assist/SiteAssistMobileTabs.tsx")).toContain('"var(--topbar-height)"');
  });
});

describe("popovers hanging off the bar", () => {
  it("drop an icon button's popover by its gutter, onto the bar's bottom edge", () => {
    // Measured in Chromium at 1440px and 430px: the 40px buttons sit 5.5px
    // from the top, and their panels start at y=52.
    expect(HEADER_ICON_BUTTON_PX).toBe(40);
    expect(HEADER_POPOVER_SIDE_OFFSET).toBe(6);
  });

  it("lands the project picker flush for both its desktop and phone pills", () => {
    // Radix adds the nub's height to the offset. Measured: -2 lands the 40px
    // desktop pill's panel at y=52 and -4 the 44px phone pill's; the old
    // fixed 4 left it 6px below the new bar.
    expect(headerNubPopoverSideOffset(40)).toBe(-2);
    expect(headerNubPopoverSideOffset(44)).toBe(-4);
    expect(read("components/ProjectSelector.tsx")).toContain(
      "sideOffset={headerNubPopoverSideOffset(",
    );
  });
});

describe("the selected caret", () => {
  it("bridges the gutter by a length derived from the token, not a fixed pixel", () => {
    render(
      <button type="button" className="group relative" data-state="open">
        <HeaderSelectedCaret />
      </button>,
    );
    const caret = screen.getByTestId("header-selected-caret");
    expect(caret.className).toContain(
      "border-t-[length:calc((var(--topbar-height)_-_2.5rem)/2_+_1px)]",
    );
    expect(caret.className).toContain("group-data-[state=open]:block");
    expect(caret).toHaveAttribute("aria-hidden");
  });

  it("is the one caret every header trigger uses", () => {
    for (const file of [
      "components/Layout.tsx",
      "components/OperatorInbox.tsx",
      "components/notes/NotesButton.tsx",
      "components/system-resources/SystemResourcesChip.tsx",
    ]) {
      const source = read(file);
      expect(source, file).toContain("<HeaderSelectedCaret />");
      // The 13px caret was sized for the 64px bar's 12px gutter.
      expect(source, file).not.toContain("border-t-[13px]");
    }
  });
});

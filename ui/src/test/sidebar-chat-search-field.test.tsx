/** @vitest-environment jsdom */

/**
 * The sidebar's chat search field (Frank, 2026-11-15): a search glyph at the left, no placeholder ("no watermark"),
 * and at the right, only while there is text, the filled circle with the × cut out of it ("the x circle is the x
 * fully in a circle, it's a common style - modern"), which empties the field. Escape empties it too.
 */
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_CHAT_SEARCH_LABEL, SidebarChatSearchField } from "@/components/sidebar/chat-search/SidebarChatSearchField";

afterEach(cleanup);

function Field({ onClear = vi.fn(), initial = "" }: { onClear?: () => void; initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <SidebarChatSearchField
      value={value}
      onChange={setValue}
      onClear={() => {
        onClear();
        setValue("");
      }}
    />
  );
}

describe("the sidebar's chat search field", () => {
  it("is a labelled search box with no placeholder, and no clear button while it is empty", () => {
    render(<Field />);
    const input = screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL });
    expect(input).not.toHaveAttribute("placeholder");
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });

  it("reads as an input, not a selected row, and focus only steps its hairline (Frank, 2026-11-16)", () => {
    // "by making it full width it looks like a selected item", and "ugly select thing is showing" on focus.
    render(<Field />);
    const box = screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL }).closest("label")!;
    const classes = box.className.split(/\s+/);
    // The inputs' hairline on no fill, 30px, the inputs' corners, on the agent row's columns: 4px outside its icon
    // (8px of list gutter and 5px here), the glyph 3px inside the border, the text 10px after the glyph. The
    // shell gallery's frame shooter measures the columns in a browser.
    expect(classes).toEqual(expect.arrayContaining(["border", "border-input", "bg-transparent", "h-[30px]", "rounded-xl", "mx-[5px]", "pl-[3px]", "gap-2.5"]));
    // No fill in any state: the only background class is transparent.
    expect(classes.filter((name) => /^(?:[\w-]+:)*bg-/.test(name))).toEqual(["bg-transparent"]);
    // Focus: the hairline steps to a soft mid-grey, the muted text tone at 45% ("the dark border is very dark,
    // softer"); no outline, no ring, no offset.
    expect(classes).toContain("focus-within:border-[color-mix(in_srgb,hsl(var(--muted-foreground))_45%,hsl(var(--sidebar-background)))]");
    expect(classes.some((name) => /^(?:[\w-]+:)*-?(?:outline|ring|shadow)/.test(name))).toBe(false);
  });

  it("shows the filled clear circle once there is text, and the circle empties it and keeps the caret", () => {
    const onClear = vi.fn();
    render(<Field onClear={onClear} />);
    const input = screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL });
    fireEvent.change(input, { target: { value: "lisbon" } });
    const clear = screen.getByRole("button", { name: "Clear search" });
    // A solid circle with the cross cut out, not an outlined ring with a stroked ×.
    const path = clear.querySelector("svg path")!;
    expect(path.getAttribute("fill")).toBe("currentColor");
    expect(path.getAttribute("fill-rule")).toBe("evenodd");
    expect(clear.querySelector("svg [stroke]")).toBeNull();
    // A 24px target, in a quiet light grey that hover takes a step darker ("and the close button, softer").
    expect(clear.className).toContain("h-6 w-6");
    expect(clear.className).toContain("text-[color-mix(in_srgb,hsl(var(--muted-foreground))_35%,hsl(var(--sidebar-background)))]");
    expect(clear.className).toContain("hover:text-[color-mix(in_srgb,hsl(var(--muted-foreground))_55%,hsl(var(--sidebar-background)))]");

    fireEvent.click(clear);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });

  it("empties on Escape and keeps the key from whatever holds the sidebar; with nothing to clear Escape passes on", () => {
    const onClear = vi.fn();
    const outer = vi.fn();
    render(
      <div onKeyDown={outer}>
        <Field onClear={onClear} initial="garden" />
      </div>,
    );
    const input = screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue("");
    expect(outer).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(outer).toHaveBeenCalledTimes(1);
  });
});

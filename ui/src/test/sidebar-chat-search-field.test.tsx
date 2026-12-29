/** @vitest-environment jsdom */

/**
 * The chat list's search box: always there, "Search" in it, the filter at its right end, and only
 * while there is text the filled circle with the × cut out of it just left
 * of the filter. Escape empties it too.
 */
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_CHAT_SEARCH_LABEL, SidebarChatSearchField } from "@/components/sidebar/chat-search/SidebarChatSearchField";

afterEach(cleanup);

const onFilter = vi.fn();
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
      end={<button type="button" onClick={onFilter}>Filter</button>}
    />
  );
}

describe("the sidebar's chat search field", () => {
  it("is a labelled search box that says Search, with no clear button while it is empty", () => {
    render(<Field />);
    expect(screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL })).toHaveAttribute("placeholder", "Search");
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });

  it("keeps the clear button left of the filter, each with its own presses and its own name", () => {
    onFilter.mockClear();
    render(<Field initial="garden" />);
    const [clear, filter] = screen.getAllByRole("button");
    expect(clear).toHaveAccessibleName("Clear search");
    // A label round the filter would hand its press to the field.
    expect(filter.closest("label")).toBeNull();
    fireEvent.click(filter);
    expect(onFilter).toHaveBeenCalledOnce();
    expect(screen.getByRole("searchbox")).toHaveValue("garden");
    expect(document.activeElement).not.toBe(screen.getByRole("searchbox"));
  });

  it("is sharp on Windows: an opaque fill behind the text, nothing that fades or moves", () => {
    render(<Field initial="garden" />);
    const box = document.querySelector("[data-sidebar-chat-search]")!;
    expect(box).toHaveClass("bg-sidebar-accent");
    for (const part of [box, ...box.querySelectorAll("*")]) {
      const classes = (part.getAttribute("class") ?? "").split(/\s+/).filter((name) => !name.endsWith("placeholder:opacity-100"));
      expect(classes.filter((name) => /opacity|will-change|animate|transition-(?:all|\[|opacity|transform)/.test(name))).toEqual([]);
    }
  });

  it("is painted after the results, so its caret's layer does not take their sharpness on Windows", () => {
    render(<Field initial="garden" />);
    expect(document.querySelector("[data-sidebar-chat-search]")).toHaveClass("relative", "z-10");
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

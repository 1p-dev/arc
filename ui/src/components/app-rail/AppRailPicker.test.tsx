import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppRailPicker } from "./AppRailPicker";

/**
 * Measured in Chromium with ClearType on: the browser gives the focused search field a layer of its own, and the names
 * drawn after it turned grey. jsdom draws nothing, so this holds the classes that made them sharp; all of them are needed.
 */
describe("the text of the app rail's picker stays sharp on Windows", () => {
  const show = () => {
    const { container } = render(<AppRailPicker what="projects" find={() => []} onPick={() => {}} />);
    return {
      box: container.firstElementChild!,
      field: screen.getByRole("combobox").parentElement!,
      list: screen.getByRole("listbox").parentElement!,
    };
  };

  it("draws the search field after the list, on a square fill of its own", () => {
    const { field } = show();
    expect(field).toHaveClass("relative", "z-10", "bg-popover");
    expect(field.className).not.toMatch(/\brounded/);
  });

  it("keeps the rows' own order inside the list, on a square fill", () => {
    const { list } = show();
    expect(list).toHaveClass("isolate", "overflow-y-auto", "bg-popover");
    expect(list.className).not.toMatch(/\brounded/);
  });

  it("keeps both squares inside the rounded corners without clipping them", () => {
    const { box } = show();
    expect(box).toHaveClass("rounded-[14px]", "p-[5px]");
    expect(box.className).not.toMatch(/\boverflow-/);
  });
});

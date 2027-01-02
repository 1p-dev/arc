/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { InboxRow, type InboxItem } from "@/components/inbox-unified/InboxParts";

/**
 * On the computer a notice's Dismiss cross takes the age's place while it shows (the pointer on the row, or focus in
 * it), so it covers no letter of the age or the state word; the age keeps its room, so nothing in the row moves. On a
 * phone the cross is always there, beside the row's own padding, and the age is never hidden. jsdom cannot lay the
 * row out: these pin the classes that do it, as the other Inbox row tests do.
 */
const ITEM: InboxItem = {
  id: "notice:1",
  kind: "finished",
  from: "ui",
  project: "ui",
  title: "The fog bell was tested.",
  preview: "",
  ago: 1,
  dismissible: true,
};

const classes = (el: Element) => (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
const age = (row: HTMLElement) => [...row.querySelectorAll("span")].find((el) => el.textContent === "1m")!;

function renderRow(phone: boolean) {
  render(
    <ul>
      <InboxRow item={ITEM} onDismiss={vi.fn()} phone={phone} />
    </ul>,
  );
  const row = document.querySelector<HTMLElement>("[data-inbox-row]")!;
  return { row, cross: screen.getByRole("button", { name: `Dismiss ${ITEM.title}` }), age: age(row) };
}

describe("a notice's Dismiss cross on the computer", () => {
  it("stands where the age stands, centred in its 32px cell and on its line", () => {
    const { cross } = renderRow(false);
    expect(classes(cross)).toEqual(expect.arrayContaining(["right-3.5", "top-1.5", "translate-y-0", "h-7", "w-7"]));
    expect(classes(cross)).not.toContain("right-1");
    expect(classes(cross)).not.toContain("top-1/2");
    expect(classes(cross)).not.toContain("-translate-y-1/2");
  });

  it("hides the age, keeping its room, exactly when the cross shows", () => {
    const { cross, age: ago } = renderRow(false);
    expect(classes(ago)).toEqual(expect.arrayContaining(["group-hover:invisible", "group-focus-within:invisible"]));
    expect(classes(cross)).toEqual(
      expect.arrayContaining(["group-hover:opacity-100", "group-focus-within:opacity-100", "focus-visible:opacity-100"]),
    );
    // `invisible` only: the age is never display:none or removed, so the grid cell and the row keep their size.
    expect(classes(ago)).not.toContain("hidden");
    expect(classes(ago)).toEqual(expect.arrayContaining(["col-[3/4]", "w-8"]));
  });
});

describe("a notice's Dismiss cross on a phone", () => {
  it("keeps its place and always shows, and the age is never hidden", () => {
    const { cross, age: ago } = renderRow(true);
    expect(classes(cross)).toEqual(expect.arrayContaining(["right-1", "top-1/2", "-translate-y-1/2", "h-11", "w-11", "opacity-100"]));
    expect(classes(ago).join(" ")).not.toContain("invisible");
  });

  it("is not on a row without Dismiss, and the age keeps its classes there too", () => {
    render(
      <ul>
        <InboxRow item={ITEM} />
      </ul>,
    );
    expect(screen.queryByRole("button", { name: /^Dismiss / })).toBeNull();
    expect(classes(age(document.querySelector<HTMLElement>("[data-inbox-row]")!)).join(" ")).not.toContain("invisible");
  });
});

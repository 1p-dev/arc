import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import FormFlow from "./FormFlow";
import SortableList from "./SortableList";
import { host } from "./test-host-b";

function items() {
  return [
    <div key="a" id="a">
      Flat white
    </div>,
    <div key="b" id="b">
      Cardamom bun
    </div>,
    <div key="c" id="c">
      Berry galette
    </div>,
  ];
}

describe("SortableList", () => {
  it("Alt with the arrow keys reorders, emits the order and announces the move", () => {
    const onChange = vi.fn();
    render(
      <SortableList {...host("order")} label="Posting order" onChange={onChange}>
        {items()}
      </SortableList>,
    );
    const list = screen.getByRole("list", { name: "Posting order" });
    const first = list.querySelector('[data-item="a"]') as HTMLElement;
    expect(first.tabIndex).toBe(0);
    fireEvent.keyDown(first, { key: "ArrowDown", altKey: true });
    expect(onChange).toHaveBeenLastCalledWith(["b", "a", "c"]);
    expect(Array.from(list.querySelectorAll("[data-item]")).map((el) => el.getAttribute("data-item"))).toEqual(["b", "a", "c"]);
    expect(screen.getByText("Moved to position 2 of 3")).toBeInTheDocument();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(onChange).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(first, { key: "ArrowUp", altKey: true });
    expect(onChange).toHaveBeenLastCalledWith(["a", "b", "c"]);
  });

  it("the order is the field's value inside a FormFlow", () => {
    const h = host("f");
    render(
      <FormFlow {...h} action={{ event: { name: "send" } }} submitLabel="Send order">
        <SortableList {...host("order")} label="Posting order">
          {items()}
        </SortableList>
      </FormFlow>,
    );
    const last = screen.getByRole("list").querySelector('[data-item="c"]') as HTMLElement;
    fireEvent.keyDown(last, { key: "ArrowUp", altKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Send order" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "send", context: { values: { order: ["a", "c", "b"] } } });
  });

  it("locking removes the grips and the help line and takes the items out of the tab order", async () => {
    const { rerender, container } = render(
      <SortableList {...host("order")} label="Posting order">
        {items()}
      </SortableList>,
    );
    expect(container.querySelectorAll("[data-grip]")).toHaveLength(3);
    expect(screen.getByText(/Drag the handle/)).toBeInTheDocument();
    rerender(
      <SortableList {...host("order")} label="Posting order" readOnly>
        {items()}
      </SortableList>,
    );
    await waitFor(() => expect(container.querySelectorAll("[data-grip]")).toHaveLength(0), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByText(/Drag the handle/)).toBeNull(), { timeout: 3000 });
    const first = container.querySelector('[data-item="a"]') as HTMLElement;
    expect(first.tabIndex).toBe(-1);
    fireEvent.keyDown(first, { key: "ArrowDown", altKey: true });
    expect(Array.from(container.querySelectorAll("[data-item]")).map((el) => el.getAttribute("data-item"))).toEqual(["a", "b", "c"]);
  });
});

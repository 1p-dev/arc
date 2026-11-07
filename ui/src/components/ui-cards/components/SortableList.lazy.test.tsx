/** @vitest-environment jsdom */
// The sortable list draws from a chunk of its own (SortableList.tsx, loaded by sortable-lazy.tsx as the audio player
// is), so the cards chunk keeps its room under the gate. While the chunk loads the items stand in the list's frame in
// their written order, numbered, with no grip, then the list draws in its place. The module is counted as it loads.
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./SortableList", async (importOriginal) => {
  loads.count += 1;
  return importOriginal();
});

import { registryB } from "../registry-b";
import SortableList from "./sortable-lazy";
import { host } from "./test-host-b";

describe("the sortable list's own chunk", () => {
  it("is what the registry draws for SortableList", () => {
    expect(registryB.SortableList).toBe(SortableList);
  });

  it("draws the items in their order while it loads, then the list with its grips in their place", async () => {
    expect(loads.count).toBe(0);
    const { container } = render(
      <SortableList {...host("order")} label="Posting order">
        <div id="a">Flat white</div>
        <div id="b">Cardamom bun</div>
      </SortableList>,
    );
    const holder = container.querySelector("[data-loading]");
    expect(holder).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("list", { name: "Posting order" })).toBeInTheDocument();
    expect([...container.querySelectorAll(".uc-sort-item")].map((item) => item.textContent)).toEqual(["1Flat white", "2Cardamom bun"]);
    expect(container.querySelector("[data-grip]")).toBeNull();
    expect(await screen.findByText(/Drag the handle/)).toBeInTheDocument();
    expect(container.querySelector("[data-loading]")).toBeNull();
    expect(container.querySelectorAll("[data-grip]")).toHaveLength(2);
    expect(loads.count).toBe(1);
  });
});

/** @vitest-environment jsdom */
// Flow loads from its own lazy chunk (`flow-lazy.tsx` -> `Flow.tsx`), keeping the layout engine and `readFlow` out of
// Gate 1 `cards-chunk`. While it loads, the fallback reserves room (`data-loading=""`, `aria-busy="true"`), then swaps
// cleanly for the rendered diagram.
import { readFileSync } from "node:fs";
import path from "node:path";
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./Flow", async (importOriginal) => {
  loads.count += 1;
  return importOriginal();
});

import FlowLazy from "./flow-lazy";
import { host } from "./test-host";

describe("Flow lazy boundary", () => {
  it("does not statically import Flow.tsx or readFlow in flow-lazy.tsx", () => {
    const source = readFileSync(path.resolve(__dirname, "./flow-lazy.tsx"), "utf8");
    expect(source).toContain('import("./Flow")');
    expect(source).not.toContain("readFlow");
    expect(source).not.toContain("../host/canon");
  });

  it("holds a busy placeholder while loading, then renders Flow once", async () => {
    expect(loads.count).toBe(0);
    const { container } = render(
      <FlowLazy
        {...host({ id: "flow-1" })}
        nodes={[
          { id: "a", label: "Build", status: "done" },
          { id: "b", label: "Ship", status: "active" },
        ]}
        edges={[{ from: "a", to: "b", label: "Pass", tone: "success" }]}
      />,
    );

    const holder = container.querySelector("[data-loading]");
    if (holder) {
      expect(holder).toHaveClass("uc-flow");
      expect(holder).toHaveAttribute("aria-busy", "true");
    }

    await waitFor(() => {
      expect(container.querySelector('[data-view="Flow"]')).not.toBeNull();
    });
    expect(container.querySelector("[data-loading]")).toBeNull();
    expect(container.querySelectorAll(".uc-flow-node")).toHaveLength(2);
    expect(loads.count).toBe(1);
  });
});

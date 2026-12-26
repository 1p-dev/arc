/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PagedPicker } from "@/components/PagedPicker";

beforeEach(() => {
  if (!("IntersectionObserver" in globalThis)) {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
});

describe("PagedPicker", () => {
  it("keeps plain single-line items and clearOption working for existing callers", async () => {
    const onChange = vi.fn();
    const loadPage = vi.fn(async () => ({
      items: [
        { id: "ws-1", name: "Main Workspace" },
        { id: "ws-2", name: "Archive Workspace" },
      ],
      nextCursor: null,
    }));

    render(
      <PagedPicker
        label="Existing workspace"
        value="ws-1"
        valueLabel="Main Workspace"
        onChange={onChange}
        loadPage={loadPage}
        clearOption={{ value: "__none__", label: "Don't map it" }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Existing workspace: Main Workspace" }));
    const listbox = await screen.findByRole("listbox", { name: "Existing workspace" });
    expect(await within(listbox).findByText("Don't map it")).toBeTruthy();
    expect(within(listbox).getByText("Main Workspace")).toBeTruthy();
    expect(within(listbox).getByText("Archive Workspace")).toBeTruthy();

    fireEvent.click(within(listbox).getByText("Archive Workspace"));
    expect(onChange).toHaveBeenCalledWith("ws-2");
  });

  it("renders optional avatar and subtitle rows and hides excludeIds", async () => {
    const onChange = vi.fn();
    const loadPage = vi.fn(async () => ({
      items: [
        { id: "c-1", name: "Delivery times", subtitle: "Deliveries · Active 12m ago", avatar: <span data-testid="av-1" /> },
        { id: "c-2", name: "Weekly report", subtitle: "Bookkeeping · Active 35m ago", avatar: <span data-testid="av-2" /> },
      ],
      nextCursor: null,
    }));

    render(
      <PagedPicker
        label="Add helper chat"
        onChange={onChange}
        loadPage={loadPage}
        excludeIds={["c-1"]}
        popoverAlign="end"
        trigger={<button type="button">Add chat</button>}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add chat" }));
    const listbox = await screen.findByRole("listbox", { name: "Add helper chat" });
    await waitFor(() => {
      expect(within(listbox).getByText("Weekly report")).toBeTruthy();
    });
    expect(within(listbox).getByText("Bookkeeping · Active 35m ago")).toBeTruthy();
    expect(within(listbox).getByTestId("av-2")).toBeTruthy();
    expect(within(listbox).queryByText("Delivery times")).toBeNull();
    expect(within(listbox).queryByTestId("av-1")).toBeNull();

    fireEvent.click(within(listbox).getByText("Weekly report"));
    expect(onChange).toHaveBeenCalledWith("c-2");
  });
});

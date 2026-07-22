/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  systems: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/monitors/hooks", () => ({
  useMemorySystemsMonitor: () => ({
    data: { systems: state.systems },
    loading: false,
    error: null,
  }),
}));

import { MemorySleepFaults } from "@/components/dashboard/MemorySleepFaults";

describe("MemorySleepFaults", () => {
  it("stays hidden when automatic sleep is healthy", () => {
    state.systems = [{ slug: "healthy", title: "Healthy", sleep_fault_at: null }];
    const { container } = render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("shows the durable fault reason and links to the affected Memory Space", () => {
    state.systems = [{
      slug: "legal-memory",
      title: "Legal memory",
      sleep_enabled: false,
      sleep_fault_at: "2026-07-21T08:00:00.000Z",
      sleep_fault_reason: "The inbox could not be cleared.",
    }];
    render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    expect(screen.getByRole("alert", { name: "Memory sleep errors" })).toHaveTextContent(
      "Only a confirmed permanent fault confined to one space switches sleep off there",
    );
    expect(screen.getByText("The inbox could not be cleared.")).toBeInTheDocument();
    expect(screen.getByText("Sleep is off for this Memory Space. Repair it, then re-enable sleep.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Legal memory/ })).toHaveAttribute(
      "href",
      "/manage/memories/legal-memory",
    );
  });

  it("distinguishes a fault history entry whose Memory Space remains enabled", () => {
    state.systems = [{
      slug: "travel-memory",
      title: "Travel memory",
      sleep_enabled: true,
      sleep_fault_at: "2026-07-21T09:00:00.000Z",
      sleep_fault_reason: "The provider timed out.",
    }];
    render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    expect(screen.getByText("Sleep remains enabled. Engram will retry after any global safety pause.")).toBeInTheDocument();
  });
});

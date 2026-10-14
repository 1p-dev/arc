/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  systems: [] as Array<Record<string, unknown>>,
  openWithPrompt: vi.fn(),
}));

vi.mock("@/monitors/hooks", () => ({
  useMemorySystemsMonitor: () => ({
    data: { systems: state.systems },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
}));

import { MemorySleepFaults } from "@/components/dashboard/MemorySleepFaults";

describe("MemorySleepFaults", () => {
  beforeEach(() => {
    state.systems = [];
    state.openWithPrompt.mockClear();
  });

  it("stays hidden when automatic sleep is healthy", () => {
    state.systems = [{ slug: "healthy", title: "Healthy", sleep_fault_at: null }];
    const { container } = render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("starts with affected spaces collapsed and reveals their durable fault details", () => {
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
      "Player One could not finish organising this Memory Space in the background",
    );
    expect(screen.queryByText("The inbox could not be cleared.")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show 1 affected space" }));

    expect(screen.getByText("The inbox could not be cleared.")).toBeInTheDocument();
    expect(screen.getByText("Sleep is off for this Memory Space. Repair it, then re-enable sleep.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Legal memory/ })).toHaveAttribute(
      "href",
      "/manage/memories/legal-memory",
    );
  });

  it("opens Site Assistant with the affected Memory Spaces", () => {
    state.systems = [
      {
        slug: "legal-memory",
        title: "Legal memory",
        sleep_fault_at: "2026-07-21T08:00:00.000Z",
      },
      {
        slug: "travel-memory",
        title: "Travel memory",
        sleep_fault_at: "2026-07-21T09:00:00.000Z",
      },
    ];
    render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Fix with assistant" }));

    expect(state.openWithPrompt).toHaveBeenCalledWith(
      expect.stringMatching(/heal-engram.*travel-memory, legal-memory/),
      { mode: "send" },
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

    fireEvent.click(screen.getByRole("button", { name: "Show 1 affected space" }));

    expect(screen.getByText("Sleep remains enabled. Engram will retry after any global safety pause.")).toBeInTheDocument();
  });
});

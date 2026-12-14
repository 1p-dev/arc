/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  systems: [] as Array<Record<string, unknown>>,
  openWithPrompt: vi.fn(),
  request: vi.fn(),
}));

vi.mock("@/monitors/hooks", () => ({
  useMemorySystemsMonitor: () => ({
    data: { systems: state.systems },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import { MemorySleepFaults } from "@/components/dashboard/MemorySleepFaults";

describe("MemorySleepFaults", () => {
  beforeEach(() => {
    state.systems = [];
    state.openWithPrompt.mockClear();
    state.request.mockReset();
    state.request.mockResolvedValue({ ok: true, payload: {} });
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

  it("says Arc (not Player One), starts with affected spaces collapsed, and offers one-step Re-enable & run on permanent faults", async () => {
    state.systems = [{
      slug: "legal-memory",
      title: "Legal memory",
      sleep_enabled: false,
      sleep_fault_at: "2026-07-21T08:00:00.000Z",
      sleep_fault_permanence: "permanent",
      sleep_fault_reason: "The inbox could not be cleared.",
    }];
    render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    const alert = screen.getByRole("alert", { name: "Memory sleep errors" });
    expect(alert).toHaveTextContent(
      "Arc could not finish organising Legal memory in the background. The inbox could not be cleared.",
    );
    expect(alert).not.toHaveTextContent("Player One");

    fireEvent.click(screen.getByRole("button", { name: "Show 1 affected space" }));

    expect(
      screen.getByText(
        "Sleep was switched off after a fault. Once fixed, Re-enable & run turns sleep back on and runs it in one step.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Legal memory/ })).toHaveAttribute(
      "href",
      "/manage/memories/legal-memory",
    );

    fireEvent.click(screen.getByRole("button", { name: "Re-enable & run" }));
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("engram.trigger", { slug: "legal-memory" });
    });
  });

  it("names held-back unsafe notes and their two choices while noting sleep continues for other notes", () => {
    state.systems = [{
      slug: "div-fold-spaces",
      title: "Fold Spaces",
      sleep_enabled: true,
      sleep_fault_at: null,
      sleep_held_back_notes: [
        {
          name: "2026-11-28-security-prs-5-and-7-review.md",
          path: "held-back/2026-11-28-security-prs-5-and-7-review.md",
          reason: "Contains vulnerability-reproduction details.",
          heldAt: "2026-11-30T01:39:04.000Z",
        },
      ],
    }];
    render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    const alert = screen.getByRole("alert", { name: "Memory sleep errors" });
    expect(alert).toHaveTextContent(
      "1 note was held back because it looks unsafe to index (2026-11-28-security-prs-5-and-7-review.md).",
    );
    expect(alert).toHaveTextContent(
      "Rewrite it without the unsafe details, or move it out of the index.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Fix with assistant" }));
    expect(state.openWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("held-back/2026-11-28-security-prs-5-and-7-review.md"),
      { mode: "send" },
    );

    fireEvent.click(screen.getByRole("button", { name: "Show 1 affected space" }));
    expect(
      screen.getByText("Sleep continues for other notes in this Memory Space."),
    ).toBeInTheDocument();
  });

  it("explains an unconfirmed run pause in plain words and offers Resume (engram.memory.cooldown.clear) and Run now", async () => {
    const futureUntil = Date.now() + 12 * 60 * 60_000;
    state.systems = [{
      slug: "div-ops",
      title: "Ops Division Memory",
      sleep_enabled: true,
      sleep_fault_at: "2026-12-14T16:48:04.098Z",
      sleep_fault_scope: "memory_space",
      sleep_fault_permanence: "unknown",
      sleep_fault_category: "completion",
      sleep_fault_code: "completion_unverified",
      sleep_fault_reason: "Engram session ended without verified completion",
      sleep_cooldown_until: futureUntil,
    }];
    render(
      <MemoryRouter>
        <MemorySleepFaults />
      </MemoryRouter>,
    );

    const alert = screen.getByRole("alert", { name: "Memory sleep errors" });
    expect(alert).toHaveTextContent(
      /Arc finished its work for Ops Division Memory but didn't confirm it, so it's paused until /,
    );

    // Resume on the card calls engram.memory.cooldown.clear.
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("engram.memory.cooldown.clear", {
        slug: "div-ops",
      });
    });

    // After resuming, Run now inside Show affected space calls engram.trigger.
    fireEvent.click(screen.getByRole("button", { name: "Show 1 affected space" }));
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => {
      expect(state.request).toHaveBeenCalledWith("engram.trigger", { slug: "div-ops" });
    });
  });

  it("opens Site Assistant with all affected Memory Spaces", () => {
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

    expect(
      screen.getByText("Sleep remains enabled. Arc will retry after any global safety pause."),
    ).toBeInTheDocument();
  });
});

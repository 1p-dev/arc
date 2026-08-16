/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    request: vi.fn(async () => ({ ok: true, payload: { sessions: [], total: 0 } })),
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
}));

vi.mock("@/components/sessions/raw-sessions", () => ({
  SessionList: () => <div>Conversation list</div>,
  SessionDetailView: () => <div>Conversation detail</div>,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    openWithPrompt: vi.fn(),
    activeDefinition: { prompts: [] },
  }),
  useAssistDefinition: vi.fn(),
}));

vi.mock("@/hooks/useInfiniteSentinel", () => ({
  useInfiniteSentinel: () => undefined,
}));

import Observe from "@/pages/Observe";

function LocationProbe() {
  return <output aria-label="Current location">{useLocation().pathname}</output>;
}

describe("Observe conversations route", () => {
  it("uses the dedicated route and keeps tab navigation in the URL", async () => {
    render(
      <MemoryRouter initialEntries={["/admin/observe/conversations"]}>
        <Routes>
          <Route path="/admin/observe" element={<><Observe /><LocationProbe /></>} />
          <Route path="/admin/observe/conversations" element={<><Observe /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>,
    );

    // The shared ResponsiveTabHeader renders plain buttons with aria-current,
    // not ARIA tablist semantics, so assert the pattern the page now uses.
    expect(screen.getByRole("button", { name: "Conversations" }))
      .toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Conversation list")).toBeInTheDocument();
    expect(screen.getByLabelText("Current location")).toHaveTextContent("/admin/observe/conversations");

    fireEvent.click(screen.getByRole("button", { name: "Trace" }));
    await waitFor(() => expect(screen.getByLabelText("Current location")).toHaveTextContent("/admin/observe"));
  });
});

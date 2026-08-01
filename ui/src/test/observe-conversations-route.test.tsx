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
      <MemoryRouter initialEntries={["/manage/observe/conversations"]}>
        <Routes>
          <Route path="/manage/observe" element={<><Observe /><LocationProbe /></>} />
          <Route path="/manage/observe/conversations" element={<><Observe /><LocationProbe /></>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByRole("tab", { name: "Conversations" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Conversation list")).toBeInTheDocument();
    expect(screen.getByLabelText("Current location")).toHaveTextContent("/manage/observe/conversations");

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Trace" }), {
      button: 0,
      ctrlKey: false,
    });
    await waitFor(() => expect(screen.getByLabelText("Current location")).toHaveTextContent("/manage/observe"));
  });
});

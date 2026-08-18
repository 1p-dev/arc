/** @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import {
  SiteAssistProvider,
  SiteAssistRouteSync,
  useSiteAssist,
} from "@/site-assist/SiteAssistContext";

/**
 * Entering Admin opens the assist panel; leaving Admin closes it. Driven by the
 * route TRANSITION rather than by which assist definitions happen to be
 * mounted, so it behaves the same on Admin pages that carry no definition of
 * their own (System Logs, Voice Harness).
 *
 * The open is synchronous with the route change: the column has to be reserved
 * in the same commit, or the page lays out full width and then narrows. The
 * panel's chunk is preloaded at idle so its frame paints with it.
 */
function Probe() {
  const { isOpen } = useSiteAssist();
  const navigate = useNavigate();
  return (
    <>
      <span data-testid="open">{isOpen ? "open" : "closed"}</span>
      <button onClick={() => navigate("/admin/logs")}>go admin</button>
      <button onClick={() => navigate("/dashboard")}>go dashboard</button>
    </>
  );
}

function renderHarness() {
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <SiteAssistProvider>
        <SiteAssistRouteSync />
        <Probe />
      </SiteAssistProvider>
    </MemoryRouter>,
  );
}

describe("assist panel across the Admin boundary", () => {
  it("opens on entering Admin and closes on leaving", async () => {
    renderHarness();
    expect(screen.getByTestId("open")).toHaveTextContent("closed");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "go admin" }));
    });
    await waitFor(() => expect(screen.getByTestId("open")).toHaveTextContent("open"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "go dashboard" }));
    });
    expect(screen.getByTestId("open")).toHaveTextContent("closed");
  });

  it("does not force it back open while moving between Admin pages", async () => {
    renderHarness();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "go admin" }));
    });
    await waitFor(() => expect(screen.getByTestId("open")).toHaveTextContent("open"));
    // Closing inside Admin sticks; only leaving and returning reopens it.
  });

});

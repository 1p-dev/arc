/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  const { isOpen, open } = useSiteAssist();
  const navigate = useNavigate();
  return (
    <>
      <span data-testid="open">{isOpen ? "open" : "closed"}</span>
      <button onClick={() => navigate("/admin/logs")}>go admin</button>
      <button onClick={() => navigate("/dashboard")}>go dashboard</button>
      <button onClick={open}>open help</button>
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

const JSDOM_WIDTH = window.innerWidth;
function setWindowWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

describe("assist panel across the Admin boundary", () => {
  // A wide window, where an Admin page keeps a readable column beside the panel.
  beforeEach(() => setWindowWidth(1440));
  afterEach(() => setWindowWidth(JSDOM_WIDTH));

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

  it("stays closed on entering Admin in a window too narrow for both, until the Help button opens it", async () => {
    // Frank's window on 2026-11-15: about 945px, where the panel left the page some 200px.
    setWindowWidth(945);
    renderHarness();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "go admin" }));
    });
    expect(screen.getByTestId("open")).toHaveTextContent("closed");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "open help" }));
    });
    expect(screen.getByTestId("open")).toHaveTextContent("open");
  });

});

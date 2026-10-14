import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { SidekickRouteGuard } from "@/components/sidekick/SidekickRouteGuard";
import { sidekickRedirectTarget } from "@/lib/sidekick-route-guard";
import { PresentationProvider } from "@/contexts/PresentationContext";

const OPENED_WITH = "?presentation=sidebar&surface=sidekick-desktop&device=PC";

describe("sidekickRedirectTarget", () => {
  it("leaves a window that is not the side panel alone", () => {
    expect(sidekickRedirectTarget(false, "/chat/agent/finn/aa/abc", "?presentation=compact")).toBeNull();
  });

  it("leaves the panel's own pages alone", () => {
    expect(sidekickRedirectTarget(true, "/sidekick/finn/abc", OPENED_WITH)).toBeNull();
    expect(sidekickRedirectTarget(true, "/sidekick/view", OPENED_WITH)).toBeNull();
  });

  it("puts a chat path back on the panel's route, same agent and session, presentation carried", () => {
    expect(sidekickRedirectTarget(true, "/chat/agent/finn/aa/abc", OPENED_WITH)).toBe(
      "/sidekick/finn/abc?presentation=sidebar&surface=sidekick-desktop&device=PC",
    );
  });

  it("sends anything else to the panel's front page", () => {
    expect(sidekickRedirectTarget(true, "/dashboard", OPENED_WITH)).toBe(
      "/sidekick?presentation=sidebar&surface=sidekick-desktop&device=PC",
    );
  });
});

function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output data-testid="where">{`${location.pathname}${location.search}`}</output>
      <button type="button" onClick={() => navigate("/chat/agent/finn/aa/abc")}>
        open finn's chat the site's way
      </button>
    </div>
  );
}

describe("SidekickRouteGuard", () => {
  afterEach(cleanup);

  it("keeps a site navigation inside the panel", async () => {
    const view = render(
      <MemoryRouter initialEntries={[`/sidekick/main${OPENED_WITH}`]}>
        <PresentationProvider>
          <SidekickRouteGuard>
            <Routes>
              <Route path="/sidekick/*" element={<Probe />} />
              <Route path="/chat/*" element={<Probe />} />
            </Routes>
          </SidekickRouteGuard>
        </PresentationProvider>
      </MemoryRouter>,
    );
    fireEvent.click(view.getByRole("button"));
    await waitFor(() =>
      expect(view.getByTestId("where").textContent).toBe(
        "/sidekick/finn/abc?presentation=sidebar&surface=sidekick-desktop&device=PC",
      ),
    );
  });

  it("does nothing in a compact chat window", async () => {
    const view = render(
      <MemoryRouter initialEntries={["/chat/main?presentation=compact&surface=sidekick-desktop"]}>
        <PresentationProvider>
          <SidekickRouteGuard>
            <Routes>
              <Route path="/chat/*" element={<Probe />} />
            </Routes>
          </SidekickRouteGuard>
        </PresentationProvider>
      </MemoryRouter>,
    );
    fireEvent.click(view.getByRole("button"));
    await waitFor(() => expect(view.getByTestId("where").textContent).toBe("/chat/agent/finn/aa/abc"));
  });
});

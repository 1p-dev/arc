import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { RiderRouteGuard } from "@/components/rider/RiderRouteGuard";
import { riderRedirectTarget } from "@/lib/rider-route-guard";
import { PresentationProvider } from "@/contexts/PresentationContext";

const OPENED_WITH = "?presentation=sidebar&surface=rider-desktop&device=PC";

describe("riderRedirectTarget", () => {
  it("leaves a window that is not the side panel alone", () => {
    expect(riderRedirectTarget(false, "/chat/agent/finn/aa/abc", "?presentation=compact")).toBeNull();
  });

  it("leaves the panel's own pages alone", () => {
    expect(riderRedirectTarget(true, "/rider/finn/abc", OPENED_WITH)).toBeNull();
    expect(riderRedirectTarget(true, "/rider/view", OPENED_WITH)).toBeNull();
  });

  it("puts a chat path back on the panel's route, same agent and session, presentation carried", () => {
    expect(riderRedirectTarget(true, "/chat/agent/finn/aa/abc", OPENED_WITH)).toBe(
      "/rider/finn/abc?presentation=sidebar&surface=rider-desktop&device=PC",
    );
  });

  it("sends anything else to the panel's front page", () => {
    expect(riderRedirectTarget(true, "/dashboard", OPENED_WITH)).toBe(
      "/rider?presentation=sidebar&surface=rider-desktop&device=PC",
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

describe("RiderRouteGuard", () => {
  afterEach(cleanup);

  it("keeps a site navigation inside the panel", async () => {
    const view = render(
      <MemoryRouter initialEntries={[`/rider/main${OPENED_WITH}`]}>
        <PresentationProvider>
          <RiderRouteGuard>
            <Routes>
              <Route path="/rider/*" element={<Probe />} />
              <Route path="/chat/*" element={<Probe />} />
            </Routes>
          </RiderRouteGuard>
        </PresentationProvider>
      </MemoryRouter>,
    );
    fireEvent.click(view.getByRole("button"));
    await waitFor(() =>
      expect(view.getByTestId("where").textContent).toBe(
        "/rider/finn/abc?presentation=sidebar&surface=rider-desktop&device=PC",
      ),
    );
  });

  it("does nothing in a compact chat window", async () => {
    const view = render(
      <MemoryRouter initialEntries={["/chat/main?presentation=compact&surface=rider-desktop"]}>
        <PresentationProvider>
          <RiderRouteGuard>
            <Routes>
              <Route path="/chat/*" element={<Probe />} />
            </Routes>
          </RiderRouteGuard>
        </PresentationProvider>
      </MemoryRouter>,
    );
    fireEvent.click(view.getByRole("button"));
    await waitFor(() => expect(view.getByTestId("where").textContent).toBe("/chat/agent/finn/aa/abc"));
  });
});

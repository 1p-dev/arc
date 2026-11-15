/** @vitest-environment jsdom */

import { act, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate, type NavigateFunction } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateAppIcons } from "@/lib/generate-icon";
import type { FaviconFace } from "@/lib/favicon/favicon-face";
import type { FaviconAgent, FaviconProject } from "@/lib/favicon/favicon-subject";

const state = vi.hoisted(() => ({
  project: null as FaviconProject | null,
  agents: [] as FaviconAgent[],
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ selectedProject: state.project }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.agents }));
// jsdom has no canvas: the drawing is draw-favicon.test.ts's. Here a face is
// "drawn" as a PNG naming its initials, so the test can see whose it is.
vi.mock("@/lib/favicon/draw-favicon", () => ({
  drawFavicon: async (face: FaviconFace) => `data:image/png;face=${encodeURIComponent(face.initials.text)}`,
}));

import { Favicon } from "./Favicon";
import { resetDrawnFavicons } from "./useFavicon";

const BRAND = "https://gateway.test/__branding__";
const designPartners: FaviconProject = { id: "p-design", name: "Design Partners", avatar: { kind: "initials" } };
const launch: FaviconProject = { id: "p-launch", name: "Client Launch", avatar: { kind: "initials" } };
const betsy: FaviconAgent = { id: "betsy", name: "Betsy", identity: {} };

let navigate: NavigateFunction;
function NavigateProbe() {
  navigate = useNavigate();
  return null;
}

function renderAt(path: string) {
  const tree = () => (
    <MemoryRouter initialEntries={[path]}>
      <NavigateProbe />
      <Favicon />
    </MemoryRouter>
  );
  const view = render(tree());
  return { rerender: () => view.rerender(tree()), unmount: view.unmount };
}

const iconHrefs = () =>
  [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"], link[rel="shortcut icon"]')].map((link) => link.getAttribute("href"));
const drawnFor = (initials: string) => `data:image/png;face=${encodeURIComponent(initials)}`;

beforeEach(async () => {
  // index.html's two icon links, then Branding with an app icon of its own.
  document.head.innerHTML = [
    '<link rel="icon" href="/__branding__/favicon.ico" sizes="any">',
    '<link rel="icon" href="/__branding__/favicon.png" type="image/png">',
    '<link rel="apple-touch-icon" href="/__branding__/apple-touch-icon.png">',
  ].join("");
  await updateAppIcons("Acme", "", true, BRAND, "1", true);
  state.project = designPartners;
  state.agents = [betsy];
  resetDrawnFavicons();
});

afterEach(() => {
  document.head.innerHTML = "";
});

describe("the browser tab's icon", () => {
  it("wears the current project's icon, and follows a project change with no reload", async () => {
    const view = renderAt("/dashboard");
    await waitFor(() => expect(iconHrefs()).toEqual([drawnFor("DP"), drawnFor("DP"), drawnFor("DP")]));

    state.project = launch;
    view.rerender();
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("CL")));
    // The home-screen icon is the installation's, whatever the tab shows.
    expect(document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute("href")).toBe(`${BRAND}/apple-touch-icon.png?v=1`);
  });

  it("wears the agent's face on its chats and its own pages, inside a project", async () => {
    renderAt("/chat/agent/betsy/aa/0b5e");
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("B")));

    act(() => navigate("/dashboard"));
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("DP")));

    act(() => navigate("/agents/betsy/settings"));
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("B")));
  });

  it("goes back to Branding's icon without a project and on Admin", async () => {
    const view = renderAt("/dashboard");
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("DP")));

    act(() => navigate("/admin/site"));
    await waitFor(() => expect(iconHrefs()).toEqual([`${BRAND}/favicon.png?v=1`, `${BRAND}/favicon.png?v=1`, `${BRAND}/favicon.ico?v=1`]));

    act(() => navigate("/dashboard"));
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("DP")));
    state.project = null;
    view.rerender();
    await waitFor(() => expect(iconHrefs()[0]).toBe(`${BRAND}/favicon.png?v=1`));
  });

  it("keeps Branding's icon as the fallback when Branding changes under a face", async () => {
    const view = renderAt("/dashboard");
    await waitFor(() => expect(iconHrefs()[0]).toBe(drawnFor("DP")));

    // A new app icon saved on the Branding page while the project's face shows.
    await updateAppIcons("Acme", "", true, BRAND, "2", true);
    expect(iconHrefs()[0]).toBe(drawnFor("DP"));

    view.unmount();
    expect(iconHrefs()).toEqual([`${BRAND}/favicon.png?v=2`, `${BRAND}/favicon.png?v=2`, `${BRAND}/favicon.ico?v=2`]);
  });
});

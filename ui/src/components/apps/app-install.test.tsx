/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenForInstallOffer, promptInstall, resetInstallOfferForTests } from "@/lib/install-prompt";
import { arcAppManifestHref, arcAppWindowHref } from "@/lib/app-routes";

/**
 * Install one of Arc's apps as an app of its own (A-1124-17): the browser's offer is held from the page's start, the
 * app's window names the app's manifest and stands inside the app's install scope, and the app menu offers "Install as
 * an app" there, only while the browser does.
 */

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => null,
}));
vi.mock("@/components/apps/useAppProject", () => ({
  useAppProject: () => ({ status: "ready", projectId: "proj-a" }),
}));
vi.mock("@/components/apps/AppView", () => ({
  AppInProject: ({ children }: { children: (projectId: string) => unknown }) => children("proj-a"),
  AppView: () => <div data-testid="app-view" />,
}));

import { AppPlaceMenu } from "./AppPlaceMenu";
import AppWindowPage from "@/pages/AppWindowPage";

/** The browser's offer, as Chromium's BeforeInstallPromptEvent carries it. */
function offer(outcome: "accepted" | "dismissed" = "accepted") {
  const event = new Event("beforeinstallprompt") as Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: string }> };
  event.prompt = vi.fn(async () => {});
  event.userChoice = Promise.resolve({ outcome });
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  listenForInstallOffer(window);
  resetInstallOfferForTests();
});
afterEach(() => resetInstallOfferForTests());

describe("the browser's offer to install", () => {
  it("is held from the page's start, used once, and dropped once the app is installed", async () => {
    expect(await promptInstall()).toBe("unavailable");
    const event = offer("accepted");
    expect(await promptInstall()).toBe("accepted");
    expect(event.prompt).toHaveBeenCalledTimes(1);
    // Spent: the browser makes a new offer if it still can.
    expect(await promptInstall()).toBe("unavailable");
    offer();
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(await promptInstall()).toBe("unavailable");
  });

  it("ignores an event that is no offer", async () => {
    act(() => {
      window.dispatchEvent(new Event("beforeinstallprompt"));
    });
    expect(await promptInstall()).toBe("unavailable");
  });
});

function menu(place: "window" | "page" | "panel") {
  render(
    <MemoryRouter>
      <AppPlaceMenu
        name="arc-live"
        title="Live arc"
        place={place}
        chat={null}
        view={() => ""}
        fullScreen={{ on: false, toggle: () => {} }}
      />
    </MemoryRouter>,
  );
  fireEvent.keyDown(screen.getByRole("button", { name: "Live arc: app menu" }), { key: "Enter" });
}

describe("Install as an app, in the app menu", () => {
  it("is in the app's own window while the browser offers it, and asks the browser when chosen", async () => {
    const event = offer();
    menu("window");
    const item = await screen.findByRole("menuitem", { name: "Install as an app" });
    fireEvent.click(item);
    await waitFor(() => expect(event.prompt).toHaveBeenCalledTimes(1));
  });

  it("is not there when the browser offers nothing", async () => {
    menu("window");
    await screen.findByRole("menuitem", { name: "Full screen" });
    expect(screen.queryByRole("menuitem", { name: "Install as an app" })).toBeNull();
  });

  it("is not there on a page or beside a chat, where the manifest is Arc's", async () => {
    offer();
    for (const place of ["page", "panel"] as const) {
      menu(place);
      await screen.findByRole("menuitem", { name: "Full screen" });
      expect([place, screen.queryByRole("menuitem", { name: "Install as an app" })]).toEqual([place, null]);
      cleanup();
    }
  });
});

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

describe("the app menu's rows (A-1126-02)", () => {
  it("has no pane choice on a page or in a window, where there is no pane to change", async () => {
    for (const place of ["page", "window"] as const) {
      menu(place);
      await screen.findByRole("menuitem", { name: "Full screen" });
      expect([place, screen.queryByRole("menuitem", { name: "In the preview pane" })]).toEqual([place, null]);
      cleanup();
    }
  });

  it("shows the hand on every row that does something, the default on one that cannot, and lines every label up", async () => {
    menu("page");
    const fullScreen = await screen.findByRole("menuitem", { name: "Full screen" });
    const page = screen.getByRole("menuitemradio", { name: "As a page" });
    const beside = screen.getByRole("menuitemradio", { name: "Beside the chat" });
    expect(fullScreen.className).toContain("cursor-pointer");
    expect(page.className).toContain("cursor-pointer");
    // No chat to sit beside: disabled, so it takes no pointer and shows the menu's own cursor.
    expect(beside).toHaveAttribute("data-disabled");
    expect(beside.className).toContain("data-[disabled]:pointer-events-none");
    // One left column: every row starts its label at the radio items' indent.
    for (const row of [fullScreen, page, beside]) expect(row.className).toContain("pl-8");
  });
});

describe("the app's window", () => {
  it("names the app's manifest while it is open, and Arc's again once it closes", () => {
    const link = document.createElement("link");
    link.rel = "manifest";
    link.href = "/__branding__/manifest.webmanifest";
    document.head.appendChild(link);
    const view = render(
      <MemoryRouter initialEntries={["/apps/window/arc/arc-live/?tab=now"]}>
        <Routes>
          <Route path="/apps/window/arc/:name" element={<AppWindowPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(link.getAttribute("href")).toBe("/__apps__/arc/arc-live/manifest.webmanifest");
    view.unmount();
    expect(link.getAttribute("href")).toBe("/__branding__/manifest.webmanifest");
    link.remove();
  });

  it("puts an address without the trailing slash inside the app's install scope, keeping its view", async () => {
    render(
      <MemoryRouter initialEntries={["/apps/window/arc/arc-live?tab=now&Chat=agent%3Amain%3Amain"]}>
        <Routes>
          <Route
            path="/apps/window/arc/:name"
            element={
              <>
                <AppWindowPage />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/apps/window/arc/arc-live/?tab=now&Chat=agent%3Amain%3Amain"));
  });

  it("is opened at the address inside the scope, and only an app's name gets a manifest", () => {
    expect(arcAppWindowHref("arc-live", "tab=now")).toBe("/apps/window/arc/arc-live/?tab=now");
    expect(arcAppWindowHref("arc-live")).toBe("/apps/window/arc/arc-live/");
    expect(arcAppManifestHref("arc-live")).toBe("/__apps__/arc/arc-live/manifest.webmanifest");
    for (const name of ["Arc-Live", "../x", "a/b", ""]) expect([name, arcAppManifestHref(name)]).toEqual([name, null]);
  });
});

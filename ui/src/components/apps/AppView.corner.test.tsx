/** @vitest-environment jsdom */
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCornerPageSlot } from "@/components/shell/corner-page-slot";
import type { AppSessionOptions, AppSessionState } from "./useAppSession";

/**
 * An app's page has no bar over the app (Frank, 25 Nov 2026, 19:26-19:28): its menu is one of the status corner's
 * round controls, beside the bell (`corner-page-slot.ts`). Where no corner is on screen, and in full screen, the bar
 * keeps it. The session and the frame are stood in for.
 */

const session = vi.hoisted(() => ({ state: { status: "loading" } as unknown }));
vi.mock("./useAppSession", () => ({
  useAppSession: (_options: AppSessionOptions) => ({ state: session.state as AppSessionState, reopen: () => {} }),
}));
vi.mock("./AppFrame", () => ({ AppFrame: () => <div data-testid="app-frame" /> }));

import { AppView } from "./AppView";

const app = { title: "Live arc" } as never;
session.state = { status: "ready", app, session: { src: "/__files__/one/", instanceId: "one" }, host: { attachPort: () => {}, dispose: () => {} } };

function page(menuInCorner: boolean) {
  return render(
    <MemoryRouter>
      <AppView name="arc-live" place="page" projectId="proj-a" initialQuery="" onOpen={() => {}} menuInCorner={menuInCorner} />
    </MemoryRouter>,
  );
}

/** A stand-in for the corner's slot, as ShellCorner and PhoneCorner mount it before the bell. */
function corner(): HTMLElement {
  const slot = document.createElement("div");
  slot.setAttribute("data-shell-corner-page-slot", "");
  document.body.appendChild(slot);
  act(() => setCornerPageSlot(slot));
  return slot;
}

afterEach(() => {
  act(() => setCornerPageSlot(null));
  document.querySelectorAll("[data-shell-corner-page-slot]").forEach((slot) => slot.remove());
});

describe("an app's menu on its page", () => {
  it("is a round control in the status corner, with no bar over the app", () => {
    const slot = corner();
    const view = page(true);
    const button = screen.getByRole("button", { name: "Live arc: app menu" });
    expect(slot.contains(button)).toBe(true);
    expect(button.className).toContain("shell-float");
    expect(view.container.querySelector("[data-app-bar]")).toBeNull();
    expect(view.container.querySelector("[data-app-view]")?.contains(button)).toBe(false);
  });

  it("stays in the app's bar where no corner is on screen, or where the place does not ask for the corner", () => {
    const alone = page(true);
    expect(alone.container.querySelector("[data-app-bar] [data-app-menu]")).not.toBeNull();
    alone.unmount();
    const slot = corner();
    const panel = page(false);
    expect(panel.container.querySelector("[data-app-bar] [data-app-menu]")).not.toBeNull();
    expect(slot.childElementCount).toBe(0);
  });

  it("leaves the corner when the page goes, so another page's corner is empty", () => {
    const slot = corner();
    const view = page(true);
    expect(slot.childElementCount).toBe(1);
    view.unmount();
    expect(slot.childElementCount).toBe(0);
  });
});

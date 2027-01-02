/** @vitest-environment jsdom */
/**
 * A configurable page opened in its own window (`/pages/window/<id>`) is the page alone, with no shell chrome or
 * floating Help launcher, matching the approved window mockup. Ordinary pages (`/dashboard`, `/pages/<id>`) keep the
 * launcher.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    isOpen: false,
    open: vi.fn(),
    openWithPrompt: vi.fn(),
    activeDefinition: { id: "dashboard", title: "Dashboard", hidden: false, coverage: { level: "page" }, prompts: [] },
  }),
}));

import SiteAssistButton from "@/site-assist/SiteAssistButton";

function launcherAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <SiteAssistButton />
    </MemoryRouter>,
  );
  return screen.queryByRole("button", { name: /^Open Help/ });
}

afterEach(() => cleanup());

describe("the Help launcher in a page's own window", () => {
  it("is not drawn on /pages/window/<id> or /pages/window/<id>/<item>", () => {
    for (const path of ["/pages/window/dashboard", "/pages/window/dashboard/tasks", "/pages/window/ops", "/pages/window/ops/"]) {
      expect(launcherAt(path)).toBeNull();
      cleanup();
    }
  });

  it("is not drawn in the window of a card or a to-do list", () => {
    for (const path of ["/items/window/todo", "/items/window/card/ui_market"]) {
      expect(launcherAt(path)).toBeNull();
      cleanup();
    }
  });

  it("stays on ordinary pages inside the shell", () => {
    for (const path of ["/dashboard", "/pages/ops"]) {
      expect(launcherAt(path)).not.toBeNull();
      cleanup();
    }
  });
});

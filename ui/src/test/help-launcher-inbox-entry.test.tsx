/** @vitest-environment jsdom */
/**
 * The round Help launcher (bottom right, 56px) sat over the reply box's microphone and its options on the Inbox page
 * with an entry open, at 1280, 1440 and 1920 (the 18 Dec 2026 mockup notes, fault 1). An open entry's page holds the
 * chat's reply box, so, as on a chat's own page, it draws no launcher; the Inbox's lists, which have no reply box,
 * keep it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { closeInbox, openInbox, resetInboxPanelForTests } from "@/lib/inbox/inbox-open";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    isOpen: false,
    open: vi.fn(),
    openWithPrompt: vi.fn(),
    activeDefinition: { id: "inbox", title: "Inbox", hidden: false, coverage: { level: "page" }, prompts: [] },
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

afterEach(() => {
  cleanup();
  resetInboxPanelForTests();
});

describe("the Help launcher on the Inbox", () => {
  it("is not drawn over an open entry's page, whose reply box it covered", () => {
    expect(launcherAt("/inbox/op_mxsq504l_c8905bfa")).toBeNull();
    expect(launcherAt("/inbox/op_mxsq504l_c8905bfa/")).toBeNull();
  });

  it("stays on the Inbox's lists, which have no reply box", () => {
    for (const path of ["/inbox", "/inbox/history", "/inbox/others"]) {
      expect(launcherAt(path)).not.toBeNull();
      cleanup();
    }
  });

  it("hides while the Inbox modal is open (list or entry) at every route and returns on close", () => {
    render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <SiteAssistButton />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("button", { name: /^Open Help/ })).not.toBeNull();

    act(() => openInbox());
    expect(screen.queryByRole("button", { name: /^Open Help/ })).toBeNull();

    act(() => openInbox("op_123"));
    expect(screen.queryByRole("button", { name: /^Open Help/ })).toBeNull();

    act(() => closeInbox());
    expect(screen.queryByRole("button", { name: /^Open Help/ })).not.toBeNull();
  });

  it("the control: stays on other pages", () => {
    expect(launcherAt("/dashboard")).not.toBeNull();
  });
});

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const assist = vi.hoisted(() => ({ isOpen: false, available: true, open: vi.fn(), close: vi.fn() }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ isOpen: assist.isOpen, open: assist.open, close: assist.close, activeDefinition: { title: "Accounts" } }),
}));
vi.mock("@/site-assist/phone-assist", () => ({ usePhoneAssistAvailable: () => assist.available }));

import { AssistButton } from "@/mobile/AssistButton";

/**
 * Frank, 2026-11-15 (private-repo/1p/plans/mobile-shell/, section 04): on a phone the page's assistant is one
 * button in the top row and a full-height sheet, not a strip of two tabs, so a page shows at most one strip, its own.
 */

afterEach(() => {
  cleanup();
  Object.assign(assist, { isOpen: false, available: true });
  assist.open.mockReset();
  assist.close.mockReset();
});

describe("the page's assistant on a phone", () => {
  it("is one button named for the page, which opens the assistant and closes it again", () => {
    const { rerender } = render(<AssistButton />);
    const button = screen.getByRole("button", { name: "Ask about Accounts" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(assist.open).toHaveBeenCalledTimes(1);
    assist.isOpen = true;
    rerender(<AssistButton />);
    fireEvent.click(screen.getByRole("button", { name: "Ask about Accounts" }));
    expect(assist.close).toHaveBeenCalledTimes(1);
  });

  it("is not there on a page with nothing to open, and there is no strip of tabs anywhere", () => {
    assist.available = false;
    render(<AssistButton />);
    expect(screen.queryByRole("button", { name: /^Ask about/ })).toBeNull();
    expect(screen.queryByRole("tablist", { name: "Page or chat" })).toBeNull();
  });

  it("opens the assistant's chat as the full-height sheet on a phone, and the column beside the page elsewhere", () => {
    const panel = readFileSync("src/site-assist/SiteAssistPanel.tsx", "utf8");
    expect(panel).toMatch(/if \(isMobile\) \{\s*return \(\s*<Drawer open onOpenChange=\{\(next\) => \{ if \(!next\) close\(\); \}\}/);
    // Its fill and no clip: one at the round corners would take ClearType from its text on Windows (measured 2026-12-24).
    expect(panel).toContain('<DrawerContent height="full" data-site-assist-panel data-site-assist-sheet className="bg-card"');
    const shell = readFileSync("src/mobile/PhoneShell.tsx", "utf8");
    expect(shell).toContain("assist={assistAvailable ? <AssistButton /> : null}");
  });
});
